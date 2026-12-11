import { IsUUID } from 'class-validator';

/** Body of POST /chat/conversations. Any other field is refused by the global ValidationPipe. */
export class OpenConversationDto {
  /** The friend to chat with. */
  @IsUUID()
  peerId: string;
}
