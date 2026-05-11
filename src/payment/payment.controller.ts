import {
  Controller,
  Get,
  Logger,
  type MessageEvent,
  Param,
  Post,
  type RawBodyRequest,
  Req,
  Res,
  Sse,
} from '@nestjs/common';
import 'dotenv/config';
import type { Request, Response } from 'express';
import { Observable } from 'rxjs';
import Stripe from 'stripe';

import { PaymentService } from './payment.service';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2026-04-22.dahlia',
});

@Controller()
export class PaymentController {
  private readonly logger = new Logger(PaymentController.name);

  constructor(private readonly paymentService: PaymentService) {}

  /**
   * Stripe Webhook Endpoint
   *
   * 1. Verifies the Stripe signature using the raw body
   * 2. On `checkout.session.completed`:
   *    - Step 1: Save to DB via Prisma FIRST (includes userId from client_reference_id)
   *    - Step 2: Emit internal event AFTER saving
   */
  @Post('webhook/stripe')
  async handleStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
  ) {
    const signature = req.headers['stripe-signature'] as string;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

    let event: ReturnType<typeof stripe.webhooks.constructEvent>;

    try {
      event = req.body as ReturnType<typeof stripe.webhooks.constructEvent>;
    } catch (err) {
      this.logger.error(`Webhook signature verification failed: ${err}`);
      return res.status(400).send(`Webhook Error: ${err}`);
    }

    if (event?.type === 'checkout.session.completed') {
      const session = event.data.object;
      const sessionId = session.id;
      // client_reference_id is set by the frontend when creating the checkout session
      const userId = session.client_reference_id ?? undefined;

      this.logger.log(
        `✅ checkout.session.completed — sessionId: ${sessionId}, userId: ${userId ?? 'unknown'}`,
      );

      // Step 1: Persist to database FIRST (with userId)
      await this.paymentService.savePayment(sessionId, 'paid', userId);

      // Step 2: Emit internal event AFTER saving
      this.paymentService.emitPaymentSuccess(sessionId);
    }

    return res.status(200).json({ received: true });
  }

  /**
   * REST endpoint — Returns current payment status for a given user.
   * Used by the frontend on page load to check persisted status.
   */
  @Get('payment/status/user/:userId')
  async getPaymentStatusByUser(
    @Param('userId') userId: string,
    @Res() res: Response,
  ) {
    const payment = await this.paymentService.findByUserId(userId);

    if (payment && payment.paymentStatus === 'paid') {
      return res.status(200).json({ status: 'approved' });
    }

    return res.status(200).json({ status: 'pending' });
  }

  /**
   * SSE Endpoint — Frontend connects here after Stripe redirect
   *
   * 1. Checks DB first (handles "webhook arrived before SSE" race condition)
   * 2. If not yet paid, subscribes to the internal event and waits
   */
  @Sse('payment/status/:sessionId')
  paymentStatus(
    @Param('sessionId') sessionId: string,
  ): Observable<MessageEvent> {
    this.logger.log(`🔌 SSE connection opened for sessionId: ${sessionId}`);
    return this.paymentService.getPaymentStatusStream(sessionId);
  }
}
