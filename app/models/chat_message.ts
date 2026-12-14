import { DateTime } from 'luxon'
import { BaseModel, belongsTo, column } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import ChatConversation from '#models/chat_conversation'
import User from '#models/user'
import type { StoredChatAttachment } from '#services/chat_attachment_service'

export default class ChatMessage extends BaseModel {
  static table = 'chat_messages'

  @column({ isPrimary: true })
  declare id: bigint | number

  @column({ columnName: 'conversation_id' })
  declare conversationId: bigint | number

  @column({ columnName: 'sender_id' })
  declare senderId: bigint | number

  @column()
  declare body: string

  @column({
    prepare: (value: StoredChatAttachment | null) => JSON.stringify(value ?? null),
    consume: (value: unknown) => {
      if (typeof value === 'string') {
        return JSON.parse(value) as StoredChatAttachment | null
      }

      return value as StoredChatAttachment | null
    },
  })
  declare attachment: StoredChatAttachment | null

  @column({ columnName: 'client_id' })
  declare clientId: string

  @column.dateTime({ autoCreate: true, columnName: 'created_at' })
  declare createdAt: DateTime

  @column.dateTime({ columnName: 'deleted_at' })
  declare deletedAt: DateTime | null

  @belongsTo(() => ChatConversation, { foreignKey: 'conversationId' })
  declare conversation: BelongsTo<typeof ChatConversation>

  @belongsTo(() => User, { foreignKey: 'senderId', localKey: 'suid' })
  declare sender: BelongsTo<typeof User>
}
