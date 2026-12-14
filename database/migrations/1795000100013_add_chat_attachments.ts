import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  async up() {
    await this.schema.raw(`
      ALTER TABLE chat_messages
      ADD COLUMN IF NOT EXISTS attachment JSONB NULL;

      ALTER TABLE group_messages
      ADD COLUMN IF NOT EXISTS attachment JSONB NULL;
    `)
  }

  async down() {
    throw new Error('Cannot roll back chat attachment columns without deleting attachment data.')
  }
}
