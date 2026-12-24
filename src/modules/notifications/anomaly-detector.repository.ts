import { TransactionType } from '@prisma/client';
import { prisma } from '../../database/prisma.client';
import {
  addBusinessDays,
  businessDateToPrismaDate,
  instantToBusinessDate,
} from '../../common/date-time/business-time';

const MILLISECONDS_PER_MINUTE = 60 * 1000;

export class AnomalyDetectorRepository {
  async getCategoryHistory(
    userId: string,
    categoryId: string,
    excludeTxnId?: string,
    days = 60,
  ): Promise<number[]> {
    const today = instantToBusinessDate(new Date());
    const sinceBusinessDate = addBusinessDays(today, -days);
    const since = businessDateToPrismaDate(sinceBusinessDate);

    const txns = await prisma.transaction.findMany({
      where: {
        userId,
        categoryId,
        type: TransactionType.EXPENSE,
        date: { gte: since },
        ...(excludeTxnId ? { id: { not: excludeTxnId } } : {}),
      },
      select: {
        amount: true,
      },
      orderBy: {
        date: 'desc',
      },
      take: 200,
    });

    return txns.map((t) => t.amount.toNumber());
  }

  async getRecentWalletTxnCount(
    userId: string,
    walletId: string,
    windowMinutes = 20,
    excludeTxnId?: string,
  ): Promise<number> {
    const since = new Date(Date.now() - windowMinutes * MILLISECONDS_PER_MINUTE);

    return prisma.transaction.count({
      where: {
        userId,
        walletId,
        createdAt: { gte: since },
        ...(excludeTxnId ? { id: { not: excludeTxnId } } : {}),
      },
    });
  }

  async getWalletBalance(userId: string, walletId: string): Promise<number> {
    const wallet = await prisma.wallet.findFirst({
      where: { id: walletId, userId },
      select: { balance: true },
    });
    return wallet ? wallet.balance.toNumber() : 0;
  }
}
