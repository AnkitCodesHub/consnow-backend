import { ChatConversationMember } from './chat-conversation-member.entity';
import { ChatConversation } from './chat-conversation.entity';
import { ChatMessage } from './chat-message.entity';
import { ChatProviderUser } from './chat-provider-user.entity';
import { ChatReadState } from './chat-read-state.entity';
import { ChatWebhookEvent } from './chat-webhook-event.entity';

/** Every chat entity, for the database options. */
export const CHAT_ENTITIES = [
  ChatProviderUser,
  ChatConversation,
  ChatConversationMember,
  ChatMessage,
  ChatReadState,
  ChatWebhookEvent,
];
