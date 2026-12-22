import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RunGeneratorTool } from './run.generator.tool';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { RagService } from '@postmill-ai/nestjs-libraries/ai/governance/rag.service';
import { FULL_PERMISSIONS } from './__tests__/tool-test.harness';

describe('RunGeneratorTool', () => {
  let agentGraphService: {
    start: ReturnType<typeof vi.fn>;
  };
  let ragService: {
    searchBrandMemory: ReturnType<typeof vi.fn>;
  };
  let notificationService: {
    notifyGeneratedPicturesSaved: ReturnType<typeof vi.fn>;
  };
  let pictureStorageService: { resolve: ReturnType<typeof vi.fn> };
  let tool: RunGeneratorTool;

  beforeEach(() => {
    agentGraphService = {
      start: vi.fn(),
    };
    ragService = {
      searchBrandMemory: vi.fn(),
    };
    notificationService = {
      notifyGeneratedPicturesSaved: vi.fn().mockResolvedValue(undefined),
    };
    pictureStorageService = {
      resolve: vi.fn().mockResolvedValue({ storeArtifact: true }),
    };
    tool = new RunGeneratorTool(
      agentGraphService as unknown as AgentGraphService,
      ragService as unknown as RagService,
      pictureStorageService as any,
      notificationService as any
    );
  });

  function withTestPermissions(access: Record<string, any>) {
    if (access?.mode === 'user' || access?.mode === 'comms') {
      return { permissions: FULL_PERMISSIONS, ...access };
    }
    return access;
  }

  const makeContext = (
    access: Record<string, any> = { mode: 'user' },
    user: Record<string, any> | null = { id: 'user-1' }
  ) => ({
    requestContext: {
      get: (key: string) => {
        if (key === 'organization') return JSON.stringify({ id: 'org-1' });
        if (key === 'user' && user) return JSON.stringify(user);
        if (key === 'access') return JSON.stringify(withTestPermissions(access));
        return undefined;
      },
    },
  });

  it('streams events and returns content plus picture file ids', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield { event: 'on_chain_start', data: { input: {} } };
        // streamed values events carry state under data.chunk
        yield {
          event: 'on_chain_stream',
          data: {
            chunk: {
              content: [
                { content: 'First post', hook: 'H1', prompt: 'P1', image: undefined },
                {
                  content: 'Second post',
                  hook: 'H2',
                  prompt: 'P2',
                  image: { id: 'file-1' },
                },
              ],
            },
          },
        };
        // terminal event carries the final state under data.output
        yield {
          event: 'on_chain_end',
          data: {
            output: {
              content: [
                { content: 'Final post', hook: 'H3', prompt: 'P3', image: { id: 'file-2' } },
              ],
            },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write about AI trends',
        format: 'one_long',
        tone: 'company',
      },
      makeContext() as any
    );

    expect(ragService.searchBrandMemory).toHaveBeenCalledWith(
      'org-1',
      'Write about AI trends',
      5
    );
    expect(agentGraphService.start).toHaveBeenCalledWith('org-1', {
      research: 'Write about AI trends',
      isPicture: false,
      format: 'one_long',
      tone: 'company',
    });
    expect(res).toEqual({
      content: ['Final post'],
      pictureFileIds: ['file-2'],
      filesUrl: '/files?highlight=file-2',
    });
    expect(notificationService.notifyGeneratedPicturesSaved).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      [{ id: 'file-2' }]
    );
  });

  it('defaults isPicture to true when provided', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_stream',
          data: {
            chunk: {
              content: [
                { content: 'Post with picture', image: { id: 'file-pic' } },
              ],
            },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write about cats',
        isPicture: true,
        format: 'one_short',
        tone: 'personal',
      },
      makeContext() as any
    );

    expect(pictureStorageService.resolve).toHaveBeenCalledWith(
      { id: 'org-1' },
      'user-1'
    );
    expect(agentGraphService.start).toHaveBeenCalledWith(
      'org-1',
      {
        research: 'Write about cats',
        isPicture: true,
        format: 'one_short',
        tone: 'personal',
      },
      undefined,
      { storeArtifact: true }
    );
    expect(res).toEqual({
      content: ['Post with picture'],
      pictureFileIds: ['file-pic'],
      filesUrl: '/files?highlight=file-pic',
    });
    expect(notificationService.notifyGeneratedPicturesSaved).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      [{ id: 'file-pic' }]
    );
  });

  it.each([
    { scenario: 'the STORAGE plan is denied', skipReason: 'storage-plan' },
    { scenario: 'hosted headroom is exhausted', skipReason: 'storage-quota' },
  ] as const)('blocks generation and library writes when $scenario', async ({ skipReason }) => {
    pictureStorageService.resolve.mockResolvedValue({
      storeArtifact: false,
      skipReason,
    });
    const generateImageResult = vi.fn();
    const saveFile = vi.fn().mockResolvedValue({
      id: 'file-denied',
      name: 'denied.png',
      path: '/uploads/denied.png',
    });
    const adapter = {
      uploadSimple: vi.fn().mockResolvedValue('https://storage.example.com/denied.png'),
      readFile: vi.fn().mockResolvedValue(Buffer.from('denied')),
      removeFile: vi.fn(),
    };
    const storageService = {
      getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn(),
    };
    const notify = vi.fn().mockResolvedValue(undefined);
    const graph = new AgentGraphService(
      {} as any,
      { saveFile } as any,
      {} as any,
      storageService as any,
      { generateImageResult } as any,
      {} as any,
      {} as any,
      { ...notificationService, notify } as any
    );
    vi.spyOn(graph, 'start').mockImplementation(
      async (_orgId, _body, userId, pictureStorage) => {
        const state = {
          isPicture: true,
          orgId: 'org-1',
          userId,
          pictureStorage,
          content: [{ content: 'Text-only result', prompt: 'A picture' }],
        } as any;
        const generated = await graph.generatePictures(state);
        const uploaded = await graph.uploadPictures({
          ...state,
          content: generated.content,
        });
        return (async function* () {
          yield { data: { output: { content: uploaded.content } } };
        })();
      }
    );
    const localTool = new RunGeneratorTool(
      graph,
      ragService as unknown as RagService,
      pictureStorageService as any,
      notificationService as any
    );
    ragService.searchBrandMemory.mockResolvedValue([]);

    const result = await localTool.run().execute(
      {
        research: 'Write without file storage',
        isPicture: true,
        format: 'one_short',
        tone: 'personal',
      },
      makeContext() as any
    );

    expect(graph.start).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ isPicture: true }),
      'user-1',
      { storeArtifact: false, skipReason }
    );
    expect(generateImageResult).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(result).toEqual({ content: ['Text-only result'], pictureFileIds: [] });
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { reason: skipReason, operation: 'generator' },
        targetUserIds: ['user-1'],
      })
    );
  });

  it('notifies with all saved files for a picture thread and links to the first', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_end',
          data: {
            output: {
              content: [
                {
                  content: 'Thread one',
                  image: { id: 'file-1', name: 'one.png', path: '/uploads/one.png' },
                },
                {
                  content: 'Thread two',
                  image: { id: 'file-2', name: 'two.png', path: '/uploads/two.png' },
                },
              ],
            },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write a picture thread',
        isPicture: true,
        format: 'thread_short',
        tone: 'company',
      },
      makeContext() as any
    );

    expect(res).toEqual({
      content: ['Thread one', 'Thread two'],
      pictureFileIds: ['file-1', 'file-2'],
      filesUrl: '/files?highlight=file-1',
    });
    expect(notificationService.notifyGeneratedPicturesSaved).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      [
        { id: 'file-1', name: 'one.png', path: '/uploads/one.png' },
        { id: 'file-2', name: 'two.png', path: '/uploads/two.png' },
      ]
    );
  });

  it('notifies the requesting user for an MCP picture run with write scope', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_end',
          data: {
            output: {
              content: [
                { content: 'MCP picture post', image: { id: 'file-mcp' } },
              ],
            },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write about MCP pictures',
        isPicture: true,
        format: 'one_short',
        tone: 'personal',
      },
      makeContext({
        mode: 'mcp',
        scopes: ['mcp:read', 'mcp:posts:write'],
      }) as any
    );

    expect(res).toEqual({
      content: ['MCP picture post'],
      pictureFileIds: ['file-mcp'],
      filesUrl: '/files?highlight=file-mcp',
    });
    expect(notificationService.notifyGeneratedPicturesSaved).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      [{ id: 'file-mcp' }]
    );
  });

  it('returns the direct link but skips the notice when no requesting user is present', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_end',
          data: {
            output: {
              content: [
                { content: 'Anonymous picture post', image: { id: 'file-anon' } },
              ],
            },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write without a user',
        isPicture: true,
        format: 'one_short',
        tone: 'personal',
      },
      makeContext({ mode: 'user' }, null) as any
    );

    expect(res).toEqual({
      content: ['Anonymous picture post'],
      pictureFileIds: ['file-anon'],
      filesUrl: '/files?highlight=file-anon',
    });
    expect(notificationService.notifyGeneratedPicturesSaved).not.toHaveBeenCalled();
  });

  it('does not fail the tool when the picture notice fails', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    notificationService.notifyGeneratedPicturesSaved.mockRejectedValueOnce(
      new Error('notification unavailable')
    );
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_end',
          data: {
            output: {
              content: [{ content: 'Saved post', image: { id: 'file-saved' } }],
            },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write despite notice failure',
        isPicture: true,
        format: 'one_short',
        tone: 'personal',
      },
      makeContext() as any
    );

    expect(res).toEqual({
      content: ['Saved post'],
      pictureFileIds: ['file-saved'],
      filesUrl: '/files?highlight=file-saved',
    });
  });

  it('returns empty content when the stream yields no state', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield { event: 'on_chain_start', data: {} };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Short brief',
        format: 'thread_short',
        tone: 'company',
      },
      makeContext() as any
    );

    expect(res).toEqual({ content: [] });
  });

  it('returns empty content when final state has no content items', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield { event: 'on_chain_end', data: { output: { content: [] } } };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Another brief',
        format: 'one_short',
        tone: 'personal',
      },
      makeContext() as any
    );

    expect(res).toEqual({ content: [] });
  });

  it('denies read access when access context is missing', async () => {
    const t = tool.run();
    await expect(
      t.execute(
        {
          research: 'Write about AI',
          format: 'one_long',
          tone: 'company',
        },
        { requestContext: { get: () => undefined } } as any
      )
    ).rejects.toThrow('Read access denied: no access context');
  });

  it('allows read access for mcp with mcp:read scope', async () => {
    ragService.searchBrandMemory.mockResolvedValue([]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_stream',
          data: {
            chunk: { content: [{ content: 'MCP post', image: undefined }] },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write about dogs',
        format: 'one_short',
        tone: 'personal',
      },
      makeContext({ mode: 'mcp', scopes: ['mcp:read'] }) as any
    );

    expect(res).toEqual({ content: ['MCP post'], pictureFileIds: [] });
  });

  it('prepends brand-memory exemplars to research when RAG returns results', async () => {
    ragService.searchBrandMemory.mockResolvedValue([
      { text: 'Past post one', sourceType: 'brand_memory', sourceId: 'p1', score: 0.9 },
      { text: 'Past post two\nwith newline', sourceType: 'brand_memory', sourceId: 'p2', score: 0.8 },
    ]);
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_stream',
          data: {
            chunk: { content: [{ content: 'Grounded post', image: undefined }] },
          },
        };
      })()
    );

    const t = tool.run();
    await t.execute(
      {
        research: 'Write about AI trends',
        format: 'one_long',
        tone: 'company',
      },
      makeContext() as any
    );

    expect(ragService.searchBrandMemory).toHaveBeenCalledWith(
      'org-1',
      'Write about AI trends',
      5
    );
    expect(agentGraphService.start).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        research:
          'Here are some past top-performing posts to echo in style:\n- Past post one\n- Past post two with newline\n\nWrite about AI trends',
      })
    );
  });

  it('falls back to original research when RAG throws', async () => {
    ragService.searchBrandMemory.mockRejectedValue(new Error('RAG disabled'));
    agentGraphService.start.mockReturnValue(
      (async function* () {
        yield {
          event: 'on_chain_stream',
          data: {
            chunk: { content: [{ content: 'Fallback post', image: undefined }] },
          },
        };
      })()
    );

    const t = tool.run();
    const res = await t.execute(
      {
        research: 'Write about AI trends',
        format: 'one_long',
        tone: 'company',
      },
      makeContext() as any
    );

    expect(agentGraphService.start).toHaveBeenCalledWith('org-1', {
      research: 'Write about AI trends',
      isPicture: false,
      format: 'one_long',
      tone: 'company',
    });
    expect(res).toEqual({ content: ['Fallback post'], pictureFileIds: [] });
  });
});
