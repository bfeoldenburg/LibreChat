import { z } from 'zod';
import getStream from 'get-stream';
import { addAbortSignal } from 'node:stream';
import { ContentTypes, FileContext } from 'librechat-data-provider';
import type { AppConfig, IMessage, IMongoFile } from '@librechat/data-schemas';
import type { Readable } from 'node:stream';
import { configuredRequestBudget } from '~/utils/timeouts';
import { resolveDownloadPath } from '~/storage/path';
import { sniffImageMimeType } from '~/files/mime';
import { walkBranch } from '~/messages/history';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const FILE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isMCPImageType(type?: string): boolean {
  return type != null && IMAGE_TYPES.includes(type);
}

export class MCPImageInputTooLargeError extends Error {}

type InputFile = Pick<IMongoFile, 'source' | 'filepath' | 'storageKey' | 'bytes'>;
type InputScope = { userId: string; tenantId?: string; conversationId?: string };
export type MCPImageHistoryRow = Pick<
  IMessage,
  | 'messageId'
  | 'parentMessageId'
  | 'isCreatedByUser'
  | 'isUserSubmitted'
  | 'expiredAt'
  | 'files'
  | 'attachments'
  | 'content'
  | 'mcpImageJobs'
>;
export type MCPCompletedImage = {
  fileId: string;
  messageId: string;
  conversationId: string;
  toolCallId?: string;
  width?: number;
  height?: number;
  displayFileId?: string;
};

const dimensions = {
  width: z.number().int().positive().optional().catch(undefined),
  height: z.number().int().positive().optional().catch(undefined),
};
const generatedImage = z.object({
  file_id: z.string().regex(FILE_ID),
  toolCallId: z
    .string()
    .regex(/^[A-Za-z0-9_:-]{1,256}$/)
    .optional()
    .catch(undefined),
  ...dimensions,
  metadata: z.object({
    mcpImage: z.literal(true),
    imageOriginalFileId: z.string().regex(FILE_ID).optional().catch(undefined),
    originalFile: z
      .object({ type: z.string(), ...dimensions })
      .optional()
      .catch(undefined),
  }),
});
const storedImageOutput = z.object({
  status: z.literal('stored'),
  delivery_status: z.literal('stored'),
  job_reference: z.string().regex(/^[0-9a-f]{32}$/),
  file_id: z.string().regex(FILE_ID),
  display_file_id: z.string().regex(FILE_ID),
  resolution: z.object(dimensions).optional(),
});
const storedImagePart = z.object({
  type: z.literal(ContentTypes.TOOL_CALL),
  tool_call: z.object({ id: generatedImage.shape.toolCallId, output: z.string().max(4096) }),
});

export function mcpImageReference(id: string): string {
  return `mcp-image-${id}`;
}

export function addMCPCompletedImage(
  images: Map<string, MCPCompletedImage>,
  item: unknown,
  conversationId: string,
  messageId: string,
): void {
  const parsed = generatedImage.safeParse(item);
  if (!parsed.success) return;
  const { file_id, metadata, width, height, toolCallId } = parsed.data;
  const original = metadata.originalFile;
  const originalId = metadata.imageOriginalFileId;
  const useOriginal = original && originalId && IMAGE_TYPES.includes(original.type);
  images.set(mcpImageReference(originalId ?? file_id), {
    fileId: useOriginal ? originalId : file_id,
    displayFileId: file_id,
    messageId,
    conversationId,
    toolCallId,
    width: useOriginal ? original.width : width,
    height: useOriginal ? original.height : height,
  });
}

function readStoredMCPImage(part: unknown) {
  const parsed = storedImagePart.safeParse(part);
  if (!parsed.success) return;
  const { id, output } = parsed.data.tool_call;
  try {
    const result = storedImageOutput.safeParse(JSON.parse(output));
    if (result.success) return { ...result.data, toolCallId: id };
  } catch {
    // Ordinary tool outputs need not be JSON.
  }
}

/** The host-written attachments are the durable record of successful delivery. */
export function collectMCPCompletedImages(
  rows: readonly MCPImageHistoryRow[],
  conversationId: string,
  parentMessageId: string,
): Map<string, MCPCompletedImage> {
  const images = new Map<string, MCPCompletedImage>();
  const now = Date.now();
  for (const row of walkBranch(rows, parentMessageId).reverse()) {
    if (row.isCreatedByUser !== false || row.isUserSubmitted === true) continue;
    if (row.expiredAt != null && new Date(row.expiredAt).getTime() <= now) continue;
    for (const item of [...(row.files ?? []), ...(row.attachments ?? [])]) {
      addMCPCompletedImage(images, item, conversationId, row.messageId);
    }
    if (!row.mcpImageJobs?.length) continue;
    // The tool result can outlive its attachment metadata. Require the matching private job
    // binding as well as the storage receipt before putting that file back in the model context.
    for (const part of row.content ?? []) {
      const result = readStoredMCPImage(part);
      if (
        !result ||
        !row.mcpImageJobs.some(
          (job) => job.fileId === result.file_id && job.toolCallId === result.toolCallId,
        )
      )
        continue;
      const reference = mcpImageReference(result.file_id);
      if (images.has(reference)) continue;
      images.set(reference, {
        fileId: result.file_id,
        displayFileId: result.display_file_id,
        messageId: row.messageId,
        conversationId,
        toolCallId: result.toolCallId,
        width: result.resolution?.width,
        height: result.resolution?.height,
      });
    }
  }
  return images;
}

export function resolveMCPCompletedImage(
  images: ReadonlyMap<string, MCPCompletedImage> | undefined,
  reference: string,
): MCPCompletedImage | undefined {
  const image = images?.get(reference);
  if (image) return image;
  for (const candidate of images?.values() ?? []) {
    if (candidate.displayFileId && mcpImageReference(candidate.displayFileId) === reference) {
      return candidate;
    }
  }
}

export function readMCPImageFileIds(req: object): string[] {
  const body = 'body' in req ? req.body : undefined;
  if (!body || typeof body !== 'object' || !('files' in body) || !Array.isArray(body.files)) {
    return [];
  }
  if (body.files.length > 64) return [];
  const ids = new Set<string>();
  for (const file of body.files as unknown[]) {
    const id = file && typeof file === 'object' && 'file_id' in file ? file.file_id : file;
    if (typeof id === 'string' && FILE_ID.test(id)) {
      ids.add(id);
    }
  }
  return [...ids];
}

export function createMCPImageInput({
  getFiles,
  readStoredImage,
}: {
  getFiles: (
    filter: {
      file_id: { $in: readonly string[] };
      user: string;
      tenantId: string | null;
      context: FileContext | { $in: FileContext[] };
      type: { $in: string[] };
      conversationId?: string;
      messageId?: string;
      'storageOperations.deleting': { $exists: false };
      'storageOperations.deletionPending': { $ne: true };
      $and: Array<{ $or: Record<string, null | { $gt: Date }>[] }>;
    },
    sort: null,
    selection: string,
    limit: number,
  ) => Promise<InputFile[] | null>;
  readStoredImage: (
    req: { config: AppConfig; user: { id: string } },
    file: InputFile,
    path: string,
    signal: AbortSignal,
  ) => Promise<Readable>;
}) {
  return async (
    scope: InputScope,
    fileIds: readonly string[],
    config: AppConfig,
    signal?: AbortSignal,
    image?: MCPCompletedImage,
  ): Promise<string | undefined> => {
    if (image && image.conversationId !== scope.conversationId) return;
    if (!image && !fileIds.length) return;
    const now = new Date();
    const files = await getFiles(
      {
        file_id: { $in: image ? [image.fileId] : fileIds },
        user: scope.userId,
        tenantId: scope.tenantId ?? null,
        context: image
          ? FileContext.image_generation
          : { $in: [FileContext.message_attachment, FileContext.image_generation] },
        ...(image && { conversationId: image.conversationId, messageId: image.messageId }),
        type: { $in: IMAGE_TYPES },
        'storageOperations.deleting': { $exists: false },
        'storageOperations.deletionPending': { $ne: true },
        $and: [
          { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
          { $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] },
        ],
      },
      null,
      'source filepath storageKey bytes',
      2,
    );
    if (files?.length !== 1) return;
    const file = files[0];
    const maxBytes = config.mcpSettings?.mediaImageInputMaxBytes ?? undefined;
    if (maxBytes != null && file.bytes > maxBytes) throw new MCPImageInputTooLargeError();
    if (!file.storageKey && !file.filepath) return;
    const budget = configuredRequestBudget(config, 'imageFetchMs', signal);
    budget.signal.throwIfAborted();
    const stream = await readStoredImage(
      { config, user: { id: scope.userId } },
      file,
      resolveDownloadPath(file),
      budget.signal,
    );
    const buffer = await getStream
      .buffer(addAbortSignal(budget.signal, stream), { maxBuffer: maxBytes ?? Infinity })
      .catch((error: unknown) => {
        if (error instanceof getStream.MaxBufferError) throw new MCPImageInputTooLargeError();
        throw error;
      });
    const type = sniffImageMimeType(buffer);
    if (isMCPImageType(type)) return buffer.toString('base64');
  };
}
