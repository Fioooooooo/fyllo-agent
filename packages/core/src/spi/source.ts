import type { ChannelAddress, TicketId } from '../domain/common.js';

/** A message to people, sent through a Source's write side. */
export interface OutboundMessage {
  /** Stable, framework-generated. Sources must be idempotent on it. */
  id: string;
  to: ChannelAddress;
  /** Already length-limited by the framework. */
  text: string;
  ticket?: TicketId;
  format?: 'plain' | 'markdown';
}
