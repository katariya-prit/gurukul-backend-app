import { randomUUID } from 'node:crypto'
import { mock } from 'node:test'
import { v2 as cloudinary } from 'cloudinary'
import hash from '@adonisjs/core/services/hash'
import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import testUtils from '@adonisjs/core/services/test_utils'
import transmit from '@adonisjs/transmit/services/main'
import ChatConversation from '#models/chat_conversation'
import ChatMessage from '#models/chat_message'
import User from '#models/user'
import { getPolicy, type UploadedChatAttachment } from '#services/chat_attachment_service'

type CloudinarySignatureUtils = typeof cloudinary.utils & {
  verify_api_response_signature: (
    publicId: string,
    version: string | number,
    signature: string
  ) => boolean
}

type CapturedBroadcast = {
  channel: string
  payload: Record<string, unknown>
}

async function createUser(roleCode?: string): Promise<User> {
  const template = await User.findByOrFail('username', 'super-admin')
  const suffix = randomUUID()
  return User.create({
    name: `Chat attachment ${suffix}`,
    username: `chat-attachment-${suffix}`,
    password: await hash.make(`test-password-${suffix}`),
    roleCode: roleCode ?? template.roleCode,
    status: 'APPROVED',
  })
}

function configureCloudinary(verify: () => boolean = () => true): () => void {
  const previous = { ...cloudinary.config() }
  cloudinary.config({
    cloud_name: 'test-cloud',
    api_key: 'test-api-key',
    api_secret: 'test-api-secret',
    secure: true,
  })
  mock.method(cloudinary.utils, 'api_sign_request', () => 'test-signature')
  mock.method(cloudinary.utils as CloudinarySignatureUtils, 'verify_api_response_signature', verify)

  return () => {
    mock.restoreAll()
    cloudinary.config(previous)
  }
}

function captureTransmissions(): CapturedBroadcast[] {
  const broadcasts: CapturedBroadcast[] = []
  mock.method(transmit, 'broadcast', async (channel: string, payload: unknown) => {
    broadcasts.push({
      channel,
      payload: payload as Record<string, unknown>,
    })
  })
  return broadcasts
}

function createUploadedAttachment(
  suid: string,
  overrides: Partial<UploadedChatAttachment> = {}
): UploadedChatAttachment {
  return {
    public_id: `gurukul/chat/${suid}/image/${randomUUID()}`,
    version: 1_765_000_000,
    signature: 'test-signature',
    resource_type: 'image',
    format: 'jpg',
    bytes: 5_000_000,
    width: 1280,
    height: 720,
    original_filename: 'photo.jpg',
    ...overrides,
  }
}

async function createGroup(createdBy: User, member: User): Promise<number> {
  const inserted = await db
    .table('groups')
    .insert({
      group_name: `Chat attachment ${randomUUID()}`,
      member_ids: [String(member.suid)],
      created_by: createdBy.suid,
    })
    .returning('group_id')

  return Number(inserted[0].group_id)
}

test.group('Chat Attachments API', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  test('returns configured limits and allowed extensions', async ({ client, assert }) => {
    const user = await createUser()
    const response = await client.get('/chat/uploads/config').loginAs(user)
    response.assertStatus(200)
    assert.equal(response.header('cache-control'), 'public, max-age=300')
    const body = response.body() as {
      success: boolean
      data: { limits: Record<string, number>; extensions: Record<string, string[]> }
    }
    assert.isTrue(body.success)
    assert.deepEqual(body.data.limits, getPolicy().limits)
    assert.deepEqual(body.data.extensions, getPolicy().extensions)
  })

  test('signs allowed uploads and rejects files above each kind limit', async ({
    client,
    assert,
  }) => {
    const user = await createUser()
    const groupId = await createGroup(user, user)
    const restore = configureCloudinary()
    try {
      const signed = await client
        .post('/chat/uploads/sign')
        .loginAs(user)
        .json({ kind: 'image', name: 'photo.jpg', size: 5_000_000 })
      signed.assertStatus(200)
      const body = signed.body() as {
        success: boolean
        data: {
          upload_url: string
          resource_type: string
          api_key: string
          fields: {
            timestamp: number
            signature: string
            folder: string
            public_id: string
            allowed_formats: string
          }
        }
      }
      assert.isTrue(body.success)
      assert.equal(body.data.upload_url, 'https://api.cloudinary.com/v1_1/test-cloud/image/upload')
      assert.equal(body.data.resource_type, 'image')
      assert.equal(body.data.api_key, 'test-api-key')
      assert.equal(body.data.fields.folder, `gurukul/chat/${String(user.suid)}/image`)
      assert.match(body.data.fields.public_id, /^[0-9a-f-]{36}$/i)
      assert.equal(body.data.fields.allowed_formats, 'jpg,jpeg,png,webp,gif')
      assert.equal(body.data.fields.signature, 'test-signature')

      const signedGroupUpload = await client
        .post('/chat/uploads/sign')
        .loginAs(user)
        .json({ kind: 'image', name: 'group-photo.jpg', size: 5_000_000, group_id: groupId })
      signedGroupUpload.assertStatus(200)
      const groupUploadData = signedGroupUpload.body() as {
        data: { fields: { folder: string; public_id: string } }
      }
      assert.equal(
        groupUploadData.data.fields.folder,
        `gurukul/chat/${String(user.suid)}/image/group_${groupId}`
      )

      const signedDocument = await client
        .post('/chat/uploads/sign')
        .loginAs(user)
        .json({ kind: 'document', name: 'report.pdf', size: 5_000_000 })
      signedDocument.assertStatus(200)
      const documentData = (
        signedDocument.body() as {
          data: {
            resource_type: string
            fields: Record<string, unknown>
          }
        }
      ).data
      assert.equal(documentData.resource_type, 'raw')
      assert.match(String(documentData.fields['public_id']), /\.pdf$/)
      assert.notProperty(documentData.fields, 'allowed_formats')

      const oversizedRequests: Array<{
        kind: 'image' | 'document' | 'video' | 'audio'
        name: string
        size: number
      }> = [
        { kind: 'image', name: 'photo.jpg', size: getPolicy().limits.image + 1 },
        { kind: 'document', name: 'report.pdf', size: getPolicy().limits.document + 1 },
        { kind: 'video', name: 'clip.mp4', size: getPolicy().limits.video + 1 },
        { kind: 'audio', name: 'voice.mp3', size: getPolicy().limits.audio + 1 },
      ]
      for (const payload of oversizedRequests) {
        const rejected = await client.post('/chat/uploads/sign').loginAs(user).json(payload)
        rejected.assertStatus(422)
        assert.isFalse((rejected.body() as { success: boolean }).success)
      }

      for (const name of ['bad.exe', 'vector.svg', 'archive.zip']) {
        const rejected = await client
          .post('/chat/uploads/sign')
          .loginAs(user)
          .json({ kind: 'image', name, size: 10_000 })
        rejected.assertStatus(422)
      }
    } finally {
      restore()
    }
  })

  test('requires authentication and allows students to sign group uploads', async ({
    client,
    assert,
  }) => {
    const unauthenticated = await client
      .post('/chat/uploads/sign')
      .json({ kind: 'image', name: 'photo.jpg', size: 10_000 })
    unauthenticated.assertStatus(401)

    const student = await User.query()
      .where('status', 'APPROVED')
      .where('role_code', 'STUDENT')
      .first()
    if (!student) throw new Error('An approved student is required for this test')
    const groupId = await createGroup(student, student)

    const restore = configureCloudinary()
    try {
      const response = await client
        .post('/chat/uploads/sign')
        .loginAs(student)
        .json({ kind: 'image', name: 'photo.jpg', size: 10_000, group_id: groupId })
      response.assertStatus(200)
      assert.isTrue((response.body() as { success: boolean }).success)
    } finally {
      restore()
    }
  })

  test('limits upload signatures to 30 per user per minute', async ({ client }) => {
    const user = await createUser()
    const otherUser = await createUser()
    const restore = configureCloudinary()
    try {
      const statuses: number[] = []
      for (let index = 0; index < 31; index++) {
        const response = await client
          .post('/chat/uploads/sign')
          .loginAs(user)
          .json({ kind: 'image', name: 'photo.jpg', size: 10_000 })
        statuses.push(response.status())
      }
      assertStatuses(statuses)

      const otherUserResponse = await client
        .post('/chat/uploads/sign')
        .loginAs(otherUser)
        .json({ kind: 'image', name: 'photo.jpg', size: 10_000 })
      otherUserResponse.assertStatus(200)
    } finally {
      restore()
    }
  })

  test('stores, broadcasts, and returns a DM attachment, then hides it after deletion', async ({
    client,
    assert,
  }) => {
    const sender = await createUser()
    const peer = await createUser()
    const attachmentInput = createUploadedAttachment(String(sender.suid))
    const restore = configureCloudinary()
    const broadcasts = captureTransmissions()
    try {
      const response = await client
        .post('/chat/messages')
        .loginAs(sender)
        .json({
          to_user_id: String(peer.suid),
          body: 'Caption',
          client_id: randomUUID(),
          attachment: attachmentInput,
        })
      response.assertStatus(200)
      const result = response.body() as {
        success: boolean
        data: Record<string, unknown>
      }
      assert.isTrue(result.success)
      const message = result.data
      const attachment = message['attachment'] as Record<string, unknown>
      assert.equal(
        attachment['url'],
        `https://res.cloudinary.com/test-cloud/image/upload/v${attachmentInput.version}/${attachmentInput.public_id}.jpg`
      )
      assert.equal(attachment['name'], 'photo.jpg')
      assert.equal(attachment['mime'], 'image/jpeg')
      assert.equal(attachment['size'], attachmentInput.bytes)
      assert.equal(
        attachment['thumb_url'],
        `https://res.cloudinary.com/test-cloud/image/upload/c_limit,f_auto,q_auto,w_480/v${attachmentInput.version}/${attachmentInput.public_id}.jpg`
      )

      const saved = await ChatMessage.findOrFail(message['id'] as string)
      assert.deepEqual(saved.attachment, {
        kind: 'image',
        resource_type: 'image',
        public_id: attachmentInput.public_id,
        version: attachmentInput.version,
        format: 'jpg',
        url: attachment['url'],
        name: 'photo.jpg',
        mime: 'image/jpeg',
        size: attachmentInput.bytes,
        width: attachmentInput.width,
        height: attachmentInput.height,
      })

      const conversation = await ChatConversation.findOrFail(message['conversation_id'] as string)
      assert.equal(conversation.lastMessagePreview, '📷 Photo · Caption')
      const messageBroadcasts = broadcasts.filter(
        (entry) => entry.payload['event'] === 'message.created'
      )
      assert.equal(messageBroadcasts.length, 2)
      assert.isTrue(
        messageBroadcasts.every(
          (entry) => (entry.payload['message'] as Record<string, unknown>)['attachment'] !== null
        )
      )

      const peerMessages = await client
        .get(`/chat/peer/${String(sender.suid)}/messages`)
        .loginAs(peer)
      peerMessages.assertStatus(200)
      const listed = (
        peerMessages.body() as {
          data: Array<Record<string, unknown>>
        }
      ).data.find((item) => item['id'] === String(message['id']))
      assert.deepEqual(listed?.['attachment'], attachment)

      const removed = await client.delete(`/chat/messages/${String(message['id'])}`).loginAs(sender)
      removed.assertStatus(200)
      const conversationMessages = await client
        .get(`/chat/conversations/${String(conversation.id)}/messages`)
        .loginAs(peer)
      conversationMessages.assertStatus(200)
      const deleted = (
        conversationMessages.body() as {
          data: Array<Record<string, unknown>>
        }
      ).data.find((item) => item['id'] === String(message['id']))
      assert.isTrue(deleted?.['deleted'] as boolean)
      assert.notProperty(deleted!, 'attachment')
    } finally {
      restore()
    }
  })

  test('stores and broadcasts a group attachment', async ({ client, assert }) => {
    const creator = await createUser()
    const member = await createUser()
    const groupId = await createGroup(creator, member)
    const attachmentInput = createUploadedAttachment(String(creator.suid), {
      public_id: `gurukul/chat/${String(creator.suid)}/image/group_${groupId}/${randomUUID()}`,
    })
    const restore = configureCloudinary()
    const broadcasts = captureTransmissions()
    try {
      const response = await client
        .post(`/chat/group_${groupId}/messages`)
        .loginAs(creator)
        .json({
          body: '',
          client_id: `group-${randomUUID()}`,
          attachment: attachmentInput,
        })
      response.assertStatus(200)
      const message = (response.body() as { data: Record<string, unknown> }).data
      const publicAttachment = message['attachment'] as Record<string, unknown>
      assert.equal(publicAttachment['name'], 'photo.jpg')
      assert.equal(
        publicAttachment['url'],
        `https://res.cloudinary.com/test-cloud/image/upload/v${attachmentInput.version}/${attachmentInput.public_id}.jpg`
      )

      const saved = await db
        .from('group_messages')
        .select('attachment')
        .where('id', String(message['id']))
        .first()
      assert.deepEqual(saved.attachment, {
        kind: 'image',
        resource_type: 'image',
        public_id: attachmentInput.public_id,
        version: attachmentInput.version,
        format: 'jpg',
        url: publicAttachment['url'],
        name: 'photo.jpg',
        mime: 'image/jpeg',
        size: attachmentInput.bytes,
        width: attachmentInput.width,
        height: attachmentInput.height,
      })

      const groupBroadcast = broadcasts.find(
        (entry) => entry.payload['event'] === 'group.message.created'
      )
      assert.isDefined(groupBroadcast)
      assert.deepEqual(
        (groupBroadcast!.payload['message'] as Record<string, unknown>)['attachment'],
        publicAttachment
      )

      const messages = await client.get(`/chat/group_${groupId}/messages`).loginAs(member)
      messages.assertStatus(200)
      const listed = (messages.body() as { data: Array<Record<string, unknown>> }).data.find(
        (item) => item['id'] === String(message['id'])
      )
      assert.deepEqual(listed?.['attachment'], publicAttachment)

      const unscopedUpload = await client
        .post(`/chat/group_${groupId}/messages`)
        .loginAs(creator)
        .json({
          body: 'Reject unscoped upload',
          attachment: createUploadedAttachment(String(creator.suid)),
        })
      unscopedUpload.assertStatus(422)
    } finally {
      restore()
    }
  })

  test('builds correct Cloudinary URLs and metadata for video, audio, and documents', async ({
    client,
    assert,
  }) => {
    const sender = await createUser()
    const peer = await createUser()
    const restore = configureCloudinary()
    captureTransmissions()
    const inputs: UploadedChatAttachment[] = [
      createUploadedAttachment(String(sender.suid), {
        public_id: `gurukul/chat/${String(sender.suid)}/video/${randomUUID()}`,
        resource_type: 'video',
        format: 'mp4',
        original_filename: 'clip.mp4',
        duration: 12.5,
      }),
      createUploadedAttachment(String(sender.suid), {
        public_id: `gurukul/chat/${String(sender.suid)}/audio/${randomUUID()}`,
        resource_type: 'video',
        format: 'm4a',
        original_filename: 'voice.m4a',
        duration: 4.2,
      }),
      createUploadedAttachment(String(sender.suid), {
        public_id: `gurukul/chat/${String(sender.suid)}/document/${randomUUID()}.pdf`,
        resource_type: 'raw',
        format: 'pdf',
        original_filename: 'report.pdf',
      }),
    ]

    try {
      const returnedAttachments: Array<Record<string, unknown>> = []
      for (const attachment of inputs) {
        const response = await client
          .post('/chat/messages')
          .loginAs(sender)
          .json({
            to_user_id: String(peer.suid),
            body: '',
            client_id: randomUUID(),
            attachment,
          })
        response.assertStatus(200)
        returnedAttachments.push(
          (response.body() as { data: { attachment: Record<string, unknown> } }).data.attachment
        )
      }

      assert.equal(returnedAttachments[0]['kind'], 'video')
      assert.equal(returnedAttachments[0]['mime'], 'video/mp4')
      assert.equal(
        returnedAttachments[0]['thumb_url'],
        `https://res.cloudinary.com/test-cloud/video/upload/f_jpg,so_0,w_480/v${inputs[0].version}/${inputs[0].public_id}`
      )
      assert.equal(returnedAttachments[1]['kind'], 'audio')
      assert.equal(returnedAttachments[1]['mime'], 'audio/mp4')
      assert.notProperty(returnedAttachments[1], 'thumb_url')
      assert.equal(returnedAttachments[2]['kind'], 'document')
      assert.equal(
        returnedAttachments[2]['url'],
        `https://res.cloudinary.com/test-cloud/raw/upload/v${inputs[2].version}/${inputs[2].public_id}`
      )
      assert.equal(returnedAttachments[2]['mime'], 'application/pdf')
      assert.notProperty(returnedAttachments[2], 'thumb_url')
    } finally {
      restore()
    }
  })

  test('rejects invalid ownership, signatures, resource types, formats, and sizes', async ({
    client,
    assert,
  }) => {
    const sender = await createUser()
    const peer = await createUser()
    const otherUser = await createUser()
    let signatureIsValid = true
    const restore = configureCloudinary(() => signatureIsValid)
    try {
      const rejectedAttachments: UploadedChatAttachment[] = [
        createUploadedAttachment(String(otherUser.suid)),
        createUploadedAttachment(String(sender.suid), { resource_type: 'raw' }),
        createUploadedAttachment(String(sender.suid), { format: 'svg' }),
        createUploadedAttachment(String(sender.suid), {
          bytes: getPolicy().limits.image + 1,
        }),
      ]
      for (const attachment of rejectedAttachments) {
        const response = await client
          .post('/chat/messages')
          .loginAs(sender)
          .json({
            to_user_id: String(peer.suid),
            body: '',
            attachment,
          })
        response.assertStatus(422)
        assert.isFalse((response.body() as { success: boolean }).success)
      }

      signatureIsValid = false
      const invalidSignature = await client
        .post('/chat/messages')
        .loginAs(sender)
        .json({
          to_user_id: String(peer.suid),
          body: 'caption',
          attachment: createUploadedAttachment(String(sender.suid)),
        })
      invalidSignature.assertStatus(422)

      const missingContent = await client
        .post('/chat/messages')
        .loginAs(sender)
        .json({
          to_user_id: String(peer.suid),
          body: '',
        })
      missingContent.assertStatus(422)
    } finally {
      restore()
    }
  })
})

function assertStatuses(statuses: number[]) {
  if (statuses.length !== 31 || statuses.slice(0, 30).some((status) => status !== 200)) {
    throw new Error('The first 30 upload signature requests must succeed.')
  }
  if (statuses[30] !== 429) {
    throw new Error('The 31st upload signature request must be rate limited.')
  }
}
