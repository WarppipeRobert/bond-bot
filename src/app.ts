import express, { type Express } from 'express';
import type { AppConfig } from './config/config.js';
import {
  handleJsonParseError,
  HealthController,
  TradingViewController
} from './http/tradingview-controller.js';
import { WebhookService } from './services/webhook-service.js';

export interface CreateAppDependencies {
  readonly config: AppConfig;
  readonly webhookService: WebhookService;
}

export function createApp(dependencies: CreateAppDependencies): Express {
  const app = express();
  const tradingViewController = new TradingViewController(dependencies.webhookService);
  const healthController = new HealthController();

  app.set('trust proxy', dependencies.config.trustProxyHops);
  app.use(express.json({ limit: '32kb' }));
  app.post('/webhooks/tradingview', tradingViewController.handle.bind(tradingViewController));
  app.get('/health', healthController.handle.bind(healthController));
  app.use(handleJsonParseError);

  return app;
}
