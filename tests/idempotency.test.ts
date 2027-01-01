import request from 'supertest';
import bcrypt from 'bcryptjs';
import { TransactionType } from '@prisma/client';
import app from '../src/app';
import { prisma } from '../src/database/prisma.client';
import { clearIdempotencyMemoryStore } from '../src/middlewares/idempotency.middleware';

describe('Idempotency-Key Integration Tests', () => {
  const testUser = {
    email: 'idempotency-test@finwise.local',
    password: 'Password@123456',
    fullName: 'Idempotency Test User',
  };

  let userId = '';
  let accessToken = '';
  let walletAId = '';
  let walletBId = '';
  let expenseCategoryId = '';

  beforeAll(async () => {
    clearIdempotencyMemoryStore();
    const defaultRole = await prisma.role.findUnique({ where: { name: 'USER' } });
    const passwordHash = await bcrypt.hash(testUser.password, 10);

    const existing = await prisma.user.findUnique({ where: { email: testUser.email } });
    if (existing) {
      await prisma.transaction.deleteMany({ where: { userId: existing.id } });
      await prisma.transfer.deleteMany({ where: { userId: existing.id } });
      await prisma.category.deleteMany({ where: { userId: existing.id } });
      await prisma.wallet.deleteMany({ where: { userId: existing.id } });
      await prisma.refreshToken.deleteMany({ where: { userId: existing.id } });
      await prisma.userDevice.deleteMany({ where: { userId: existing.id } });
      await prisma.user.deleteMany({ where: { id: existing.id } });
    }

    const user = await prisma.user.create({
      data: {
        email: testUser.email,
        password: passwordHash,
        fullName: testUser.fullName,
        roleId: defaultRole!.id,
        isActive: true,
      },
    });
    userId = user.id;

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: testUser.email, password: testUser.password });

    accessToken = loginRes.body.data.accessToken;

    const walletARes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ name: 'Idem Wallet A', balance: '1000000.00', currency: 'VND' });
    walletAId = walletARes.body.data.id;

    const walletBRes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ name: 'Idem Wallet B', balance: '0.00', currency: 'VND' });
    walletBId = walletBRes.body.data.id;

    const category = await prisma.category.create({
      data: {
        userId,
        name: 'Idem Expense',
        type: TransactionType.EXPENSE,
        isSystem: false,
      },
    });
    expenseCategoryId = category.id;
  });

  afterAll(async () => {
    await prisma.transaction.deleteMany({ where: { userId } });
    await prisma.transfer.deleteMany({ where: { userId } });
    await prisma.category.deleteMany({ where: { userId } });
    await prisma.wallet.deleteMany({ where: { userId } });
    await prisma.refreshToken.deleteMany({ where: { userId } });
    await prisma.userDevice.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it('replays POST /api/v1/transactions and deducts balance only once', async () => {
    const key = 'tx-idem-replay-001';
    const payload = {
      walletId: walletAId,
      categoryId: expenseCategoryId,
      type: 'EXPENSE',
      amount: '150000.00',
      description: 'Idempotent Lunch',
      date: '2027-01-01',
    };

    const res1 = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', key)
      .send(payload);

    expect(res1.status).toBe(201);
    expect(res1.headers['idempotency-replayed']).toBeUndefined();

    const res2 = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', key)
      .send(payload);

    expect(res2.status).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    expect(res2.body.data.id).toBe(res1.body.data.id);

    const walletA = await prisma.wallet.findUnique({ where: { id: walletAId } });
    expect(walletA?.balance.toFixed(2)).toBe('850000.00');
  });

  it('returns 422 when reusing Idempotency-Key with a different amount', async () => {
    const key = 'tx-idem-replay-001';
    const res = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', key)
      .send({
        walletId: walletAId,
        categoryId: expenseCategoryId,
        type: 'EXPENSE',
        amount: '999999.00',
        description: 'Tampered Lunch',
        date: '2027-01-01',
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
  });

  it('replays POST /api/v1/transfers and moves funds only once', async () => {
    const key = 'tr-idem-replay-001';
    const payload = {
      sourceWalletId: walletAId,
      destinationWalletId: walletBId,
      amount: '200000.00',
      note: 'Idempotent Transfer',
      transferredAt: '2027-01-01',
    };

    const res1 = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', key)
      .send(payload);

    expect(res1.status).toBe(201);

    const res2 = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', key)
      .send(payload);

    expect(res2.status).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    expect(res2.body.data.id).toBe(res1.body.data.id);

    const walletA = await prisma.wallet.findUnique({ where: { id: walletAId } });
    const walletB = await prisma.wallet.findUnique({ where: { id: walletBId } });
    expect(walletA?.balance.toFixed(2)).toBe('650000.00');
    expect(walletB?.balance.toFixed(2)).toBe('200000.00');
  });
});
