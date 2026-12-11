import { MessagingConfig } from '../messaging.config';
import { MessagingProvider } from './messaging-provider';
import { StreamMessagingProvider } from './stream-messaging.provider';

/**
 * Builds the chat provider named in the settings. Used by ChatModule, which is loaded only
 * when MESSAGING_ENABLED=true, so being asked for a provider while chat is off is a mistake.
 */
export function createMessagingProvider(config: MessagingConfig): MessagingProvider {
  if (!config.enabled) {
    throw new Error('A chat provider was requested while MESSAGING_ENABLED is not true');
  }
  switch (config.provider) {
    case 'stream':
      return new StreamMessagingProvider({ apiKey: config.stream.apiKey, apiSecret: config.stream.apiSecret });
    default:
      // Unreachable while "stream" is the only provider; protects the day another one is added.
      throw new Error('Unknown chat provider');
  }
}
