import { randomUUID } from 'node:crypto'
import { v2 as cloudinary } from 'cloudinary'
import env from '#start/env'

export type ChatAttachmentKind = 'image' | 'video' | 'audio' | 'document'
export type ChatAttachmentResourceType = 'image' | 'video' | 'raw'

export type StoredChatAttachment = {
  kind: ChatAttachmentKind
  resource_type: ChatAttachmentResourceType
  public_id: string
  version: number
  format: string
  url: string
  name: string
  mime: string
  size: number
  width?: number
  height?: number
  duration?: number
}

export type PublicChatAttachment = {
  kind: ChatAttachmentKind
  url: string
  name: string
  mime: string
  size: number
  width?: number
  height?: number
  duration?: number
  thumb_url?: string
}

export type UploadedChatAttachment = {
  public_id: string
  version: number
  signature: string
  resource_type: string
  format?: string | null
  bytes: number
  width?: number
  height?: number
  duration?: number
  original_filename?: string | null
}

export type SerializedChatMessage =
  | {
      id: string
      conversation_id: string
      sender_id: string
      body: string
      client_id: string
      deleted: true
      created_at: string
    }
  | {
      id: string
      conversation_id: string
      sender_id: string
      body: string
      client_id: string
      deleted: false
      created_at: string
      attachment: PublicChatAttachment | null
    }

type ChatAttachmentPolicy = {
  limits: Record<ChatAttachmentKind, number>
  extensions: Record<ChatAttachmentKind, string[]>
}

type CloudinaryConfiguration = {
  cloudName: string
  apiKey: string
  apiSecret: string
}

type CloudinarySignatureUtils = typeof cloudinary.utils & {
  verify_api_response_signature: (
    publicId: string,
    version: string | number,
    signature: string
  ) => boolean
}

const defaultLimits: Record<ChatAttachmentKind, number> = {
  image: 20_971_520,
  document: 41_943_040,
  video: 104_857_600,
  audio: 10_485_760,
}

const allowedExtensions: Record<ChatAttachmentKind, string[]> = {
  image: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
  video: ['mp4', 'webm', 'mov'],
  audio: ['mp3', 'm4a', 'aac', 'wav', 'ogg'],
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv'],
}

const mimeTypes: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
}

cloudinary.config({
  cloud_name: env.get('CLOUDINARY_CLOUD_NAME'),
  api_key: env.get('CLOUDINARY_API_KEY'),
  api_secret: env.get('CLOUDINARY_API_SECRET'),
  secure: true,
})

function readLimit(value: number | undefined, fallback: number, envName: string): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${envName} must be a positive integer.`)
  }
  return value
}

function getCloudinaryConfiguration(): CloudinaryConfiguration {
  const config = cloudinary.config()
  if (!config.cloud_name || !config.api_key || !config.api_secret) {
    throw new Error('Cloudinary upload configuration is unavailable.')
  }

  return {
    cloudName: config.cloud_name,
    apiKey: config.api_key,
    apiSecret: config.api_secret,
  }
}

function extensionOf(name: string): string {
  const basename = name.replace(/\\/g, '/').split('/').pop() ?? ''
  const separator = basename.lastIndexOf('.')
  return separator < 0 ? '' : basename.slice(separator + 1).toLowerCase()
}

function isAttachmentKind(value: string): value is ChatAttachmentKind {
  return value === 'image' || value === 'video' || value === 'audio' || value === 'document'
}

function isResourceType(value: string): value is ChatAttachmentResourceType {
  return value === 'image' || value === 'video' || value === 'raw'
}

function resourceTypeForKind(kind: ChatAttachmentKind): ChatAttachmentResourceType {
  if (kind === 'image') return 'image'
  if (kind === 'document') return 'raw'
  return 'video'
}

function makeAssetUrl(
  cloudName: string,
  resourceType: ChatAttachmentResourceType,
  publicId: string,
  version: number,
  format: string
): string {
  const baseUrl = `https://res.cloudinary.com/${cloudName}/${resourceType}/upload/v${version}/${publicId}`
  return resourceType === 'raw' ? baseUrl : `${baseUrl}.${format}`
}

function makeThumbnailUrl(attachment: StoredChatAttachment, cloudName: string): string | undefined {
  if (attachment.kind === 'image') {
    return `https://res.cloudinary.com/${cloudName}/image/upload/c_limit,f_auto,q_auto,w_480/v${attachment.version}/${attachment.public_id}.${attachment.format}`
  }
  if (attachment.kind === 'video') {
    return `https://res.cloudinary.com/${cloudName}/video/upload/f_jpg,so_0,w_480/v${attachment.version}/${attachment.public_id}`
  }
  return undefined
}

function isStoredAttachment(value: unknown): value is StoredChatAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate['kind'] === 'string' &&
    isAttachmentKind(candidate['kind']) &&
    typeof candidate['resource_type'] === 'string' &&
    isResourceType(candidate['resource_type']) &&
    typeof candidate['public_id'] === 'string' &&
    typeof candidate['version'] === 'number' &&
    typeof candidate['format'] === 'string' &&
    typeof candidate['url'] === 'string' &&
    typeof candidate['name'] === 'string' &&
    typeof candidate['mime'] === 'string' &&
    typeof candidate['size'] === 'number'
  )
}

export function getPolicy(): ChatAttachmentPolicy {
  return {
    limits: {
      image: readLimit(
        env.get('CHAT_MAX_IMAGE_BYTES'),
        defaultLimits.image,
        'CHAT_MAX_IMAGE_BYTES'
      ),
      document: readLimit(
        env.get('CHAT_MAX_DOCUMENT_BYTES'),
        defaultLimits.document,
        'CHAT_MAX_DOCUMENT_BYTES'
      ),
      video: readLimit(
        env.get('CHAT_MAX_VIDEO_BYTES'),
        defaultLimits.video,
        'CHAT_MAX_VIDEO_BYTES'
      ),
      audio: readLimit(
        env.get('CHAT_MAX_AUDIO_BYTES'),
        defaultLimits.audio,
        'CHAT_MAX_AUDIO_BYTES'
      ),
    },
    extensions: {
      image: [...allowedExtensions.image],
      video: [...allowedExtensions.video],
      audio: [...allowedExtensions.audio],
      document: [...allowedExtensions.document],
    },
  }
}

export function kindOf(extension: string): ChatAttachmentKind | null {
  const normalized = extension.replace(/^\./, '').toLowerCase()
  const policy = getPolicy()
  for (const kind of ['image', 'video', 'audio', 'document'] as const) {
    if (policy.extensions[kind].includes(normalized)) return kind
  }
  return null
}

export function resourceTypeOf(kind: ChatAttachmentKind): ChatAttachmentResourceType {
  return resourceTypeForKind(kind)
}

export function mimeOf(extension: string): string | null {
  return mimeTypes[extension.replace(/^\./, '').toLowerCase()] ?? null
}

export function sanitizeName(name: string): string {
  const basename = name.replace(/\\/g, '/').split('/').pop() ?? ''
  const sanitized = basename
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 150)
  return sanitized || 'attachment'
}

export function buildUrl(input: {
  resourceType: ChatAttachmentResourceType
  publicId: string
  version: number
  format: string
}): string {
  const { cloudName } = getCloudinaryConfiguration()
  return makeAssetUrl(cloudName, input.resourceType, input.publicId, input.version, input.format)
}

export function previewText(
  kind: ChatAttachmentKind,
  name: string,
  caption?: string | null
): string {
  const label =
    kind === 'image'
      ? '📷 Photo'
      : kind === 'video'
        ? '🎬 Video'
        : kind === 'audio'
          ? '🎵 Audio'
          : `📄 ${name}`
  const trimmedCaption = caption?.trim()
  const preview = trimmedCaption ? `${label} · ${trimmedCaption}` : label
  return preview.slice(0, 120)
}

export function signUpload(input: {
  suid: string
  kind: ChatAttachmentKind
  name: string
  groupId?: number
}): {
  upload_url: string
  resource_type: ChatAttachmentResourceType
  api_key: string
  fields: {
    timestamp: number
    signature: string
    folder: string
    public_id: string
    allowed_formats?: string
  }
} {
  const config = getCloudinaryConfiguration()
  const policy = getPolicy()
  const extension = extensionOf(input.name)
  if (!policy.extensions[input.kind].includes(extension)) {
    throw new Error('File extension is not allowed for this attachment type.')
  }

  const resourceType = resourceTypeForKind(input.kind)
  const folder = `gurukul/chat/${input.suid}/${input.kind}${
    input.groupId === undefined ? '' : `/group_${input.groupId}`
  }`
  const publicId = `${randomUUID()}${input.kind === 'document' ? `.${extension}` : ''}`
  const timestamp = Math.floor(Date.now() / 1000)
  const signedParams: {
    timestamp: number
    folder: string
    public_id: string
    allowed_formats?: string
  } = {
    folder,
    public_id: publicId,
    timestamp,
  }
  if (resourceType !== 'raw') {
    signedParams.allowed_formats = policy.extensions[input.kind].join(',')
  }
  const signature = cloudinary.utils.api_sign_request(signedParams, config.apiSecret)

  return {
    upload_url: `https://api.cloudinary.com/v1_1/${config.cloudName}/${resourceType}/upload`,
    resource_type: resourceType,
    api_key: config.apiKey,
    fields: {
      ...signedParams,
      signature,
    },
  }
}

export function buildStoredAttachment(
  input: UploadedChatAttachment,
  suid: string,
  groupId?: number
): { attachment: StoredChatAttachment } | { error: string } {
  const publicIdSegments = input.public_id.split('/')
  const kindSegment = publicIdSegments[3]
  const scopeSegment = publicIdSegments.length === 6 ? publicIdSegments[4] : undefined
  const fileId = publicIdSegments.length === 6 ? publicIdSegments[5] : publicIdSegments[4]
  if (
    (publicIdSegments.length !== 5 && publicIdSegments.length !== 6) ||
    publicIdSegments[0] !== 'gurukul' ||
    publicIdSegments[1] !== 'chat' ||
    publicIdSegments[2] !== suid ||
    !kindSegment ||
    !isAttachmentKind(kindSegment)
  ) {
    return { error: 'Attachment does not belong to the authenticated user.' }
  }

  if (
    (groupId === undefined && scopeSegment !== undefined) ||
    (groupId !== undefined && scopeSegment !== `group_${groupId}`)
  ) {
    return { error: 'Attachment upload scope does not match this chat.' }
  }

  const kind = kindSegment
  const resourceType = resourceTypeForKind(kind)
  if (input.resource_type !== resourceType) {
    return { error: 'Attachment resource type does not match its file type.' }
  }

  const policy = getPolicy()
  if (!fileId) return { error: 'Attachment identifier is invalid.' }
  const publicIdExtension = extensionOf(fileId)
  const format = (kind === 'document' ? publicIdExtension : (input.format ?? '')).toLowerCase()
  if (!policy.extensions[kind].includes(format)) {
    return { error: 'Attachment format is not allowed.' }
  }
  if (kind === 'document' && input.format && input.format.toLowerCase() !== format) {
    return { error: 'Attachment format does not match its public identifier.' }
  }
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 1) {
    return { error: 'Attachment size is invalid.' }
  }
  if (input.bytes > policy.limits[kind]) {
    return { error: 'Attachment exceeds the maximum allowed size.' }
  }
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    return { error: 'Attachment version is invalid.' }
  }

  try {
    getCloudinaryConfiguration()
  } catch {
    return { error: 'Cloudinary upload configuration is unavailable.' }
  }
  const signatureUtils = cloudinary.utils as CloudinarySignatureUtils
  if (
    !signatureUtils.verify_api_response_signature(input.public_id, input.version, input.signature)
  ) {
    return { error: 'Attachment signature is invalid.' }
  }

  const mime = mimeOf(format)
  if (!mime) return { error: 'Attachment MIME type is unsupported.' }

  const name = sanitizeName(input.original_filename || format)
  const stored: StoredChatAttachment = {
    kind,
    resource_type: resourceType,
    public_id: input.public_id,
    version: input.version,
    format,
    url: buildUrl({
      resourceType,
      publicId: input.public_id,
      version: input.version,
      format,
    }),
    name,
    mime,
    size: input.bytes,
  }
  if (input.width !== undefined) stored.width = input.width
  if (input.height !== undefined) stored.height = input.height
  if (input.duration !== undefined) stored.duration = input.duration

  return { attachment: stored }
}

export function serializeAttachment(value: unknown): PublicChatAttachment | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value
  if (!isStoredAttachment(parsed)) {
    throw new Error('Stored chat attachment has an invalid shape.')
  }

  const config = getCloudinaryConfiguration()
  const serialized: PublicChatAttachment = {
    kind: parsed.kind,
    url: parsed.url,
    name: parsed.name,
    mime: parsed.mime,
    size: parsed.size,
  }
  if (parsed.width !== undefined) serialized.width = parsed.width
  if (parsed.height !== undefined) serialized.height = parsed.height
  if (parsed.duration !== undefined) serialized.duration = parsed.duration
  const thumbnailUrl = makeThumbnailUrl(parsed, config.cloudName)
  if (thumbnailUrl) serialized.thumb_url = thumbnailUrl
  return serialized
}
