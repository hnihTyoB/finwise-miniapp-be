import {
  AnomalyEvaluationResultDto,
  EvaluateAnomalyInputDto,
} from './anomaly-detector.dto';
import { AnomalyDetectorRepository } from './anomaly-detector.repository';
import { AnomalyMathEngine } from './anomaly-math';

export class AnomalyDetectorService {
  private readonly repository = new AnomalyDetectorRepository();

  async evaluateTransaction(
    userId: string,
    input: EvaluateAnomalyInputDto,
  ): Promise<AnomalyEvaluationResultDto> {
    const parsedAmount = parseFloat(input.amount);
    const amountNum = Number.isFinite(parsedAmount) ? Math.max(0, parsedAmount) : 0;

    const dateObj = input.occurredAt ?? new Date();

    // Vietnam timezone hour (UTC+7)
    const hourOfDayVietnam = (dateObj.getUTCHours() + 7) % 24;

    const [categoryHistory, recentTxnCount, walletBalance] = await Promise.all([
      this.repository.getCategoryHistory(
        userId,
        input.categoryId,
        input.transactionId,
      ),
      this.repository.getRecentWalletTxnCount(
        userId,
        input.walletId,
        20,
        input.transactionId,
      ),
      this.repository.getWalletBalance(userId, input.walletId),
    ]);

    return AnomalyMathEngine.evaluate({
      amount: amountNum,
      historicalCategoryAmounts: categoryHistory,
      recentWalletTxnCount: recentTxnCount,
      walletBalance,
      hourOfDayVietnam,
    });
  }
}
