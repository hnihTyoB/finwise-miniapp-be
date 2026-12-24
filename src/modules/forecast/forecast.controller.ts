import { NextFunction, Request, Response } from 'express';
import {
  budgetDepletionQuerySchema,
  forecastQuerySchema,
} from './forecast.validation';
import { ForecastService } from './forecast.service';
import { runSimulationSchema } from './simulation.validation';
import { SimulationService } from './simulation.service';

export class ForecastController {
  private readonly service = new ForecastService();
  private readonly simulationService = new SimulationService();

  getRunway = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = forecastQuerySchema.parse(req.query);
      const data = await this.service.getRunway(req.user.id, query);
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };

  getBudgetDepletion = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = budgetDepletionQuerySchema.parse(req.query);
      const data = await this.service.getBudgetDepletion(req.user.id, query);
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };

  runSimulation = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = runSimulationSchema.parse(req.body);
      const data = await this.simulationService.runSimulation(req.user.id, input);
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };

  getSimulationPresets = async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await this.simulationService.getPresets();
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };
}
