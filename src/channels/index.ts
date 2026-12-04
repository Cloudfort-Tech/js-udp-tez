// Protocol types, validation, and frame parsing.
export {
  TezChannelError,
  unsupported,
  validateChannel,
  validateEvent,
  parseFrame,
} from './protocol.js';
export type {
  JsonValue,
  PresenceMember,
  ConnectionStatus,
  ChannelFrame,
} from './protocol.js';

// Channel handle (event binding, presence roster, lifecycle callbacks).
export { TezChannel } from './channel.js';
export type { EventCallback, AllEventsCallback } from './channel.js';

// Client (WebSocket connection, auth, subscribe/unsubscribe, reconnect).
export { TezChannelsClient } from './client.js';
export type {
  TezChannelsOptions,
  ChannelWebSocket,
  ChannelWebSocketConstructor,
  ChannelAuthRequest,
  ChannelAuthResponse,
  ChannelAuthorizer,
} from './client.js';
