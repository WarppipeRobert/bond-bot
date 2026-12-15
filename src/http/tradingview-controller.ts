import type { NextFunction, Request, Response } from 'express';
import type { SignalPayload } from '../domain/signal.js';
import { WebhookService } from '../services/webhook-service.js';

export class TradingViewController {
  public constructor(private readonly webhookService: WebhookService) {}

  public async handle(request: Request, response: Response): Promise<void> {
    try {
      const result = await this.webhookService.receive({
        sourceIp: request.ip ?? '',
        payload: request.body as SignalPayload
      });

      if (result.kind === 'unauthorized') {
        response.sendStatus(401);
        return;
      }
      if (result.kind === 'rejected') {
        response.status(400).json({ accepted: false, error: result.reason });
        return;
      }

      response.status(200).json({ accepted: true, id: result.id });
    } catch {
      response.sendStatus(500);
    }
  }
}

export class HealthController {
  public handle(_request: Request, response: Response): void {
    response.status(200).json({ status: 'ok' });
  }
}

export function handleJsonParseError(
  error: unknown,
  _request: Request,
  response: Response,
  next: NextFunction
): void {
  if (error instanceof SyntaxError && 'body' in error) {
    response.sendStatus(400);
    return;
  }

  next(error);
}
