import { Readable } from 'node:stream';
import { FileContext } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import {
  bindMCPCompletedImages,
  getMCPAttachedImageContext,
  getMCPImageCompletionContext,
  getMCPRequestContext,
} from './request';
import {
  createMCPImageInput,
  MCPImageInputTooLargeError,
  readMCPImageFileIds,
  resolveMCPCompletedImage,
} from './input';

const id = 'bc14b3b8-458e-456f-8677-f2da2b6f027e';
const scope = { userId: 'a'.repeat(24), tenantId: 'tenant-a' };
const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const file = { source: 'local', filepath: '/images/example.png', bytes: image.length };

it('takes only attachment IDs from the turn and reads the stored file', async () => {
  const ids = readMCPImageFileIds({
    body: { files: [{ file_id: id, filepath: 'https://external.invalid' }, id, '../example'] },
  });
  expect(ids).toEqual([id]);
  const getFiles = jest.fn(async () => [file]);
  const readStoredImage = jest.fn(async () => Readable.from([image]));
  const input = createMCPImageInput({ getFiles, readStoredImage });

  await expect(input(scope, ids, {} as AppConfig)).resolves.toBe(image.toString('base64'));
  expect(getFiles).toHaveBeenCalledWith(
    expect.objectContaining({
      file_id: { $in: ids },
      user: scope.userId,
      tenantId: scope.tenantId,
      context: { $in: [FileContext.message_attachment, FileContext.image_generation] },
    }),
    null,
    expect.any(String),
    2,
  );
  expect(readStoredImage).toHaveBeenCalledWith(
    expect.anything(),
    file,
    file.filepath,
    expect.any(AbortSignal),
  );
});

it('tells the model about one selected tool-routed image without exposing its file ID', () => {
  const req = {
    body: { files: [id] },
    config: {
      mcpSettings: {
        mediaImageAttachmentTools: { media: { upscale_image: 'image_job' as const } },
      },
    },
  };
  getMCPRequestContext(req);
  const selected = { file_id: id, type: 'image/png', llmDeliveryPath: 'none' as const };
  const other = { ...selected, file_id: '51fb56a7-9035-4b8f-b4f0-ac9169a0a746' };

  expect(getMCPAttachedImageContext(req, [selected])).toMatch(/Omit image_reference/);
  expect(getMCPAttachedImageContext(req, [selected])).not.toContain(id);
  expect(getMCPAttachedImageContext(req, [other])).toBeUndefined();
  expect(
    getMCPAttachedImageContext(req, [{ ...selected, llmDeliveryPath: 'provider' }]),
  ).toBeUndefined();

  const multiple = { ...req, body: { files: [id, other.file_id] } };
  getMCPRequestContext(multiple);
  expect(getMCPAttachedImageContext(multiple, [selected, other])).toBeUndefined();
});

it('reads a stored image above the former size limit when the input selects it unambiguously', async () => {
  const largeImage = Buffer.alloc(5 * 1024 * 1024);
  image.copy(largeImage);
  const largeFile = { ...file, bytes: largeImage.length };
  const getFiles = jest.fn(async () => [file, largeFile]);
  const readStoredImage = jest.fn(async () => Readable.from([largeImage]));
  const input = createMCPImageInput({ getFiles, readStoredImage });

  await expect(input(scope, [id], {} as AppConfig)).resolves.toBeUndefined();
  expect(readStoredImage).not.toHaveBeenCalled();

  getFiles.mockResolvedValueOnce([largeFile]);
  await expect(input(scope, [id], {} as AppConfig)).resolves.toBe(largeImage.toString('base64'));
});

it('enforces an explicitly configured limit on the stored size and streamed bytes', async () => {
  const getFiles = jest.fn(async () => [file]);
  const readStoredImage = jest.fn(async () => Readable.from([image, image]));
  const input = createMCPImageInput({ getFiles, readStoredImage });
  const config = { mcpSettings: { mediaImageInputMaxBytes: image.length } } as AppConfig;

  getFiles.mockResolvedValueOnce([{ ...file, bytes: image.length + 1 }]);
  await expect(input(scope, [id], config)).rejects.toThrow(MCPImageInputTooLargeError);
  expect(readStoredImage).not.toHaveBeenCalled();

  await expect(input(scope, [id], config)).rejects.toThrow(MCPImageInputTooLargeError);
  readStoredImage.mockResolvedValueOnce(Readable.from([image]));
  await expect(input(scope, [id], config)).resolves.toBe(image.toString('base64'));
});

it('recovers a stored image from a prior tool receipt only with its private job binding', () => {
  const req = { body: {} };
  const request = getMCPRequestContext(req);
  const display = '51fb56a7-9035-4b8f-b4f0-ac9169a0a746';
  const row = {
    messageId: 'original',
    isCreatedByUser: false,
    content: [
      {
        type: 'tool_call',
        tool_call: {
          id: 'generate',
          output: JSON.stringify({
            job_reference: 'a'.repeat(32),
            status: 'stored',
            delivery_status: 'stored',
            file_id: id,
            display_file_id: display,
            resolution: { width: 1024, height: 1024 },
          }),
        },
      },
    ],
  };
  bindMCPCompletedImages(req, [row], 'conversation', 'original');
  expect(getMCPImageCompletionContext(req)).toBeUndefined();

  bindMCPCompletedImages(
    req,
    [{ ...row, mcpImageJobs: [{ fileId: id, key: 'job', toolCallId: 'generate' }] }],
    'conversation',
    'original',
  );
  expect(getMCPImageCompletionContext(req)).toContain(`"image_reference":"mcp-image-${id}"`);
  expect(
    resolveMCPCompletedImage(request?.mediaCompletedImages, `mcp-image-${display}`),
  ).toMatchObject({
    fileId: id,
    messageId: row.messageId,
    toolCallId: 'generate',
    width: 1024,
    height: 1024,
  });
});

it('reports completed images on the active branch with their originating tool calls', () => {
  const req = { body: {} };
  getMCPRequestContext(req);
  const second = '9ca8ff03-65cd-40a4-8c13-b16c30708392';
  const sibling = 'e314a4f0-327d-4439-97c6-86471d4b6d9f';
  const attachment = (file_id: string, toolCallId: string) => ({
    file_id,
    toolCallId,
    width: 800,
    height: 600,
    metadata: { mcpImage: true },
  });
  bindMCPCompletedImages(
    req,
    [
      { messageId: 'root', isCreatedByUser: true, files: [attachment(sibling, 'upload')] },
      {
        messageId: 'first',
        parentMessageId: 'root',
        isCreatedByUser: false,
        attachments: [attachment(id, 'call1')],
      },
      {
        messageId: 'other',
        parentMessageId: 'first',
        isCreatedByUser: false,
        attachments: [attachment(sibling, 'other-call')],
      },
      {
        messageId: 'second',
        parentMessageId: 'first',
        isCreatedByUser: false,
        attachments: [attachment(second, 'call2')],
      },
      { messageId: 'pending', parentMessageId: 'second', isCreatedByUser: false },
    ],
    'conversation',
    'pending',
  );

  const facts = getMCPImageCompletionContext(req)?.split('\n')[1];
  expect(JSON.parse(facts!)).toEqual([
    {
      image_number: 1,
      image_reference: `mcp-image-${id}`,
      status: 'image_ready',
      tool_call_id: 'call1',
      width: 800,
      height: 600,
    },
    {
      image_number: 2,
      image_reference: `mcp-image-${second}`,
      status: 'image_ready',
      tool_call_id: 'call2',
      width: 800,
      height: 600,
    },
  ]);
});

it('checks the exact generated-image owner, tenant, conversation, and message before reading', async () => {
  const selected = { fileId: id, conversationId: 'conversation', messageId: 'first' };
  const getFiles = jest.fn(async () => [file]);
  const readStoredImage = jest.fn(async () => Readable.from([image]));
  const input = createMCPImageInput({ getFiles, readStoredImage });
  const config = {} as AppConfig;
  await expect(
    input({ ...scope, conversationId: 'other' }, [], config, undefined, selected),
  ).resolves.toBeUndefined();
  expect(getFiles).not.toHaveBeenCalled();

  await expect(
    input({ ...scope, conversationId: 'conversation' }, [], config, undefined, selected),
  ).resolves.toBe(image.toString('base64'));
  expect(getFiles).toHaveBeenCalledWith(
    expect.objectContaining({
      file_id: { $in: [id] },
      user: scope.userId,
      tenantId: scope.tenantId,
      context: FileContext.image_generation,
      conversationId: 'conversation',
      messageId: 'first',
    }),
    null,
    expect.any(String),
    2,
  );
});
