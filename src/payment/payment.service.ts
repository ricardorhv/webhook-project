import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Observable, fromEvent, map, filter, take } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PaymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async savePayment(sessionId: string, paymentStatus: string, userId?: string) {
    return this.prisma.payment.upsert({
      where: { sessionId },
      update: { paymentStatus, ...(userId ? { userId } : {}) },
      create: { sessionId, paymentStatus, userId },
    });
  }

  async findBySessionId(sessionId: string) {
    return this.prisma.payment.findUnique({
      where: { sessionId },
    });
  }

  async findByUserId(userId: string) {
    return this.prisma.payment.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  emitPaymentSuccess(sessionId: string) {
    this.eventEmitter.emit('payment.success', { sessionId });
  }

  /**
   * Returns an Observable that:
   * 1. Checks the DB first — if the payment is already "paid", emits immediately
   * 2. Otherwise, subscribes to the "payment.success" event and waits for a match
   *
   * This two-step approach eliminates the race condition where the webhook
   * might arrive before the SSE connection is established.
   */
  getPaymentStatusStream(sessionId: string): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      this.findBySessionId(sessionId).then((payment) => {
        if (payment && payment.paymentStatus === 'paid') {
          // Webhook already arrived — send immediately and close
          subscriber.next({
            data: { status: 'paid', sessionId },
          } as MessageEvent);
          subscriber.complete();
          return;
        }

        // Webhook hasn't arrived yet — listen for the internal event
        const eventStream$ = fromEvent(
          this.eventEmitter,
          'payment.success',
        ).pipe(
          filter((payload: { sessionId: string }) => payload.sessionId === sessionId),
          take(1),
          map(
            () =>
              ({
                data: { status: 'paid', sessionId },
              }) as MessageEvent,
          ),
        );

        eventStream$.subscribe({
          next: (event) => subscriber.next(event),
          complete: () => subscriber.complete(),
          error: (err) => subscriber.error(err),
        });
      });
    });
  }
}
