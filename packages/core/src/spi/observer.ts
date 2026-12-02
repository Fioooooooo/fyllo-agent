import type { DomainEvent } from '../domain/events.js';

export interface Observer {
  /** Called after commit. Must not throw into the engine; failures are logged. */
  on(event: DomainEvent): void | Promise<void>;
}
