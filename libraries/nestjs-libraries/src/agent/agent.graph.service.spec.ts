import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';

const mockLangchainModel = {
  withStructuredOutput: vi.fn().mockReturnValue({}),
  bindTools: vi.fn().mockReturnValue({}),
};

const mockDoGenerate = vi.fn().mockResolvedValue({
  text: 'Mocked structured output',
  usage: { promptTokens: 10, completionTokens: 5 },
});

const mockLanguageModel = {
  modelId: 'gpt-4.1',
  doGenerate: mockDoGenerate,
};

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-model.provider', () => ({
  AIModelProvider: class {
    langchainModel = vi.fn().mockResolvedValue(mockLangchainModel);
    imageModel = vi.fn().mockResolvedValue({
      generate: vi.fn().mockResolvedValue('https://cdn.example.com/agent-image.png'),
    });
    languageModel = vi.fn().mockResolvedValue(mockLanguageModel);
    resolveConfigForScope = vi
      .fn()
      .mockResolvedValue({ providerId: 'openai', modelId: 'gpt-x' });
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class {
    findAllExistingCategories = vi.fn().mockResolvedValue([{ category: 'Tech' }, { category: 'Business' }]);
    findAllExistingTopicsOfCategory = vi.fn().mockResolvedValue([{ topic: 'AI' }, { topic: 'Cloud' }]);
    findPopularPosts = vi.fn().mockResolvedValue([{ content: 'Popular post', hook: 'A great hook' }]);
    findFreeDateTime = vi.fn().mockResolvedValue(new Date('2026-06-10T09:00:00Z'));
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/file/file.service', () => ({
  FileService: class {
    saveFile = vi.fn().mockResolvedValue({
      id: 'uploaded-file-id-123',
      name: 'uploaded.png',
      path: '/uploads/uploaded.png',
    });
    findBySaveAttemptKey = vi.fn().mockResolvedValue(null);
  },
}));

const { mockUploadAdapter, mockStorageService } = vi.hoisted(() => ({
  mockUploadAdapter: {
    uploadSimple: vi.fn().mockResolvedValue('https://storage.example.com/uploaded.png'),
    readFile: vi.fn().mockResolvedValue(Buffer.from('stored-image')),
    removeFile: vi.fn().mockResolvedValue(undefined),
  },
  mockStorageService: {
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service', () => ({
  StorageService: class {
    getLocalAdapterForOrg = vi.fn().mockResolvedValue(mockUploadAdapter);
    assertWithinQuota = mockStorageService.assertWithinQuota;
  },
}));

vi.mock('@langchain/core/messages', () => ({
  BaseMessage: class {},
  HumanMessage: class {
    content: string;
    constructor(content: string) {
      this.content = content;
    }
  },
  ToolMessage: class {
    content: string;
    constructor(content: string) {
      this.content = content;
    }
  },
}));

vi.mock('@langchain/core/prompts', () => ({
  ChatPromptTemplate: {
    fromTemplate: vi.fn().mockReturnValue({
      pipe: vi.fn().mockReturnValue({
        pipe: vi.fn().mockReturnValue({
          invoke: vi.fn().mockResolvedValue({}),
        }),
        invoke: vi.fn().mockResolvedValue({}),
      }),
    }),
  },
}));

vi.mock('@langchain/langgraph', () => ({
  END: '__end__',
  START: '__start__',
  StateGraph: class {
    private nodes: Map<string, any> = new Map();
    private edges: Map<string, string> = new Map();
    addNode(name: string, fn: any) {
      this.nodes.set(name, fn);
      return this;
    }
    addEdge(from: string, to: string) {
      this.edges.set(from, to);
      return this;
    }
    addConditionalEdges(from: string, fn: any) {
      this.edges.set(from, fn);
      return this;
    }
    compile() {
      return {
        streamEvents: vi.fn().mockResolvedValue([]),
      };
    }
  },
}));

vi.mock('@langchain/langgraph/prebuilt', () => ({
  ToolNode: class {},
}));

vi.mock('@langchain/tavily', () => ({
  TavilySearch: class {},
}));

vi.mock('dayjs', () => {
  const actualDayjs = vi.importActual('dayjs');
  return {
    default: () => ({
      format: () => '2026-06-05T12:00:00.000Z',
    }),
  };
});

import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import { ChatOpenAI } from '@langchain/openai';
import { AgentGraphService, contentZod } from './agent.graph.service';
import type { AiMediaService } from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import type { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';

describe('AgentGraphService', () => {
  let service: AgentGraphService;
  let aiModelProvider: AIModelProvider;
  let postsService: PostsService;
  let fileService: FileService;
  let storageService: StorageService;
  let aiMediaService: { generateImageResult: ReturnType<typeof vi.fn> };
  let budget: { checkBudget: ReturnType<typeof vi.fn>; recordSpend: ReturnType<typeof vi.fn> };
  let guardrails: { checkOutput: ReturnType<typeof vi.fn> };
  let notificationService: {
    notify: ReturnType<typeof vi.fn>;
    notifyGeneratedImageNotSaved: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    postsService = new (PostsService as any)();
    fileService = new (FileService as any)();
    aiModelProvider = new (AIModelProvider as any)();
    storageService = new (StorageService as any)();
    aiMediaService = {
      generateImageResult: vi.fn().mockResolvedValue({
        multi: false,
        image: 'https://cdn.example.com/agent-image.png',
        images: ['https://cdn.example.com/agent-image.png'],
      }),
    };
    budget = {
      checkBudget: vi.fn().mockResolvedValue({ allowed: true }),
      recordSpend: vi.fn().mockResolvedValue(undefined),
    };
    guardrails = {
      checkOutput: vi.fn().mockImplementation((c: string) => Promise.resolve(c)),
    };
    notificationService = {
      notify: vi.fn().mockResolvedValue(undefined),
      notifyGeneratedImageNotSaved: vi.fn().mockResolvedValue(undefined),
    };
    service = new AgentGraphService(
      postsService,
      fileService,
      aiModelProvider,
      storageService,
      aiMediaService as unknown as AiMediaService,
      budget as any,
      guardrails as any,
      notificationService as unknown as NotificationService,
    );
  });

  describe('constructor', () => {
    it('injects AIModelProvider, PostsService, and FileService', () => {
      expect((service as any)._aiModelProvider).toBe(aiModelProvider);
      expect((service as any)._postsService).toBe(postsService);
      expect((service as any)._fileService).toBe(fileService);
    });

    it('injects StorageService', () => {
      expect((service as any)._storageService).toBe(storageService);
    });
  });

  describe('_getModel', () => {
    it('calls langchainModel with scope "generator" and orgId', async () => {
      await (service as any)._getModel('org-123');

      expect(aiModelProvider.langchainModel).toHaveBeenCalledWith('generator', 'org-123');
    });

    it('returns the langchain model from the provider', async () => {
      const model = await (service as any)._getModel('org-456');

      expect(model).toBe(mockLangchainModel);
    });
  });

  describe('contentZod (OpenAI strict json_schema)', () => {
    // Capture what ChatOpenAI actually puts in the request body's
    // `response_format.json_schema.schema` — the same conversion the model
    // performs on invoke. OpenAI strict mode rejects any property listed in
    // `properties` but missing from `required`.
    const sentContentSchema = (
      isPicture: boolean,
      format: 'one_short' | 'one_long' | 'thread_short' | 'thread_long'
    ) => {
      const model = new ChatOpenAI({ apiKey: 'sk-test', model: 'gpt-4.1' });
      const structured: any = model.withStructuredOutput(
        contentZod(isPicture, format)
      );
      const responseFormat = (model as any)._getResponseFormat(
        structured.first.defaultOptions.response_format
      );
      return responseFormat.json_schema;
    };

    const expectEveryPropertyRequired = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (node.properties) {
        expect(new Set(node.required ?? [])).toEqual(
          new Set(Object.keys(node.properties))
        );
        expect(node.additionalProperties).toBe(false);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(expectEveryPropertyRequired);
        else expectEveryPropertyRequired(value);
      }
    };

    it.each([
      ['one_short', false],
      ['one_long', false],
      ['thread_short', false],
      ['one_short', true],
    ] as const)(
      '%s schema (isPicture=%s) lists every property in required',
      (format, isPicture) => {
        const jsonSchema = sentContentSchema(isPicture, format);

        expect(jsonSchema.strict).toBe(true);
        expectEveryPropertyRequired(jsonSchema.schema);

        const content = jsonSchema.schema.properties.content;
        const item = content.type === 'array' ? content.items : content;
        expect(item.required).toContain('website');
        expect(item.properties.website.anyOf).toContainEqual({
          type: 'null',
        });
      }
    );

    it('keeps the image prompt required when pictures are enabled', () => {
      const jsonSchema = sentContentSchema(true, 'one_short');
      const content = jsonSchema.schema.properties.content;

      expect(content.required).toContain('prompt');
    });
  });

  describe('generatePictures (§10.3 — routed through the media surface)', () => {
    it('calls AiMediaService.generateImageResult with the prompt and orgId', async () => {
      const state = {
        isPicture: true,
        orgId: 'org-1',
        pictureStorage: { storeArtifact: true },
        content: [{ prompt: 'A scenic landscape at sunset' }],
      } as any;

      const result = await service.generatePictures(state);

      expect(aiMediaService.generateImageResult).toHaveBeenCalledWith(
        'A scenic landscape at sunset',
        { orgId: 'org-1', userId: undefined, storeArtifact: true },
      );
      expect(result.content[0].image).toBe('https://cdn.example.com/agent-image.png');
    });

    it('defaults to denying picture generation when storage options are missing', async () => {
      const state = {
        isPicture: true,
        orgId: 'org-1',
        userId: 'user-1',
        content: [{ content: 'Post text', prompt: 'A scenic landscape' }],
      } as any;

      const generated = await service.generatePictures(state);
      const uploaded = await service.uploadPictures({
        ...state,
        content: generated.content,
      });

      expect(aiMediaService.generateImageResult).not.toHaveBeenCalled();
      expect(mockUploadAdapter.uploadSimple).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(uploaded.content[0].image).toBeUndefined();
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: { reason: 'storage-unavailable', operation: 'generator' },
        })
      );
    });

    it('skips paid generation and both library writes without media:create', async () => {
      const state = {
        isPicture: true,
        orgId: 'org-1',
        userId: 'user-1',
        pictureStorage: {
          storeArtifact: false,
          skipReason: 'media-permission' as const,
        },
        content: [{ content: 'Post text', prompt: 'A scenic landscape' }],
      } as any;

      const generated = await service.generatePictures(state);
      const uploaded = await service.uploadPictures({
        ...state,
        content: generated.content,
      });

      expect(aiMediaService.generateImageResult).not.toHaveBeenCalled();
      expect(mockUploadAdapter.uploadSimple).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(uploaded.content).toEqual([
        { content: 'Post text', prompt: 'A scenic landscape', image: undefined, storedFile: undefined },
      ]);
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: 'Post pictures not generated',
          message: expect.stringContaining('does not include media creation'),
          metadata: { reason: 'media-permission', operation: 'generator' },
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          channels: { email: false, push: false, inApp: true, comms: false },
        })
      );
    });

    it.each([
      ['storage-plan', 'does not include file storage'],
      ['storage-quota', 'reached its hosted storage limit'],
      ['storage-unavailable', 'could not be confirmed'],
    ] as const)('explains why picture generation was skipped: %s', async (skipReason, message) => {
      const state = {
        isPicture: true,
        orgId: 'org-1',
        userId: 'user-1',
        pictureStorage: { storeArtifact: false, skipReason },
        content: [{ content: 'Post text', prompt: 'A scenic landscape' }],
      } as any;

      const generated = await service.generatePictures(state);

      expect(aiMediaService.generateImageResult).not.toHaveBeenCalled();
      expect(generated.content[0].image).toBeUndefined();
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(message),
          metadata: { reason: skipReason, operation: 'generator' },
        })
      );
    });

    it('reuses a localhost stored file instead of uploading it again', async () => {
      const storedFile = {
        id: 'stored-image',
        name: 'ai-image-1.png',
        path: 'http://localhost:4200/uploads/org-1/image.png',
      };
      aiMediaService.generateImageResult.mockResolvedValue({
        multi: false,
        image: storedFile.path,
        images: [storedFile.path],
        storedFile,
      });
      const state = {
        isPicture: true,
        orgId: 'org-1',
        userId: 'user-1',
        pictureStorage: { storeArtifact: true },
        content: [{ prompt: 'A scenic landscape' }],
      } as any;

      const generated = await service.generatePictures(state);
      const uploaded = await service.uploadPictures({
        ...state,
        content: generated.content,
      });

      expect(mockUploadAdapter.uploadSimple).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(uploaded.content[0].image).toEqual(storedFile);
    });

    it('does not upload a second copy when centralized storage is uncertain', async () => {
      aiMediaService.generateImageResult.mockResolvedValue({
        multi: false,
        image: 'https://cdn.example.com/agent-image.png',
        images: ['https://cdn.example.com/agent-image.png'],
        storageUncertain: true,
      });
      const state = {
        isPicture: true,
        orgId: 'org-1',
        userId: 'user-1',
        pictureStorage: { storeArtifact: true },
        content: [{ prompt: 'A scenic landscape' }],
      } as any;

      const generated = await service.generatePictures(state);
      await service.uploadPictures({ ...state, content: generated.content });

      expect(generated.content).toHaveLength(1);
      expect(generated.content[0].image).toBeUndefined();
      expect(mockUploadAdapter.uploadSimple).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'save-failed',
      );
    });

    it('returns unchanged state when isPicture is false', async () => {
      const state = {
        isPicture: false,
        orgId: 'org-2',
        content: [{ prompt: 'some prompt' }],
      } as any;

      const result = await service.generatePictures(state);

      expect(aiMediaService.generateImageResult).not.toHaveBeenCalled();
      expect(result).toEqual({});
    });

    it('caps the image fan-out at 10 items (bounds model-driven spend)', async () => {
      const state = {
        isPicture: true,
        orgId: 'org-cap',
        pictureStorage: { storeArtifact: true },
        content: Array.from({ length: 15 }, (_, i) => ({ prompt: `p${i}` })),
      } as any;

      const result = await service.generatePictures(state);

      expect(aiMediaService.generateImageResult).toHaveBeenCalledTimes(10);
      expect(result.content).toHaveLength(10);
    });

    it('handles image generation failure gracefully', async () => {
      const failingMedia = {
        generateImageResult: vi.fn().mockRejectedValue(new Error('Image gen failed')),
      };
      const svc = new AgentGraphService(
        postsService,
        fileService,
        aiModelProvider,
        storageService,
        failingMedia as unknown as AiMediaService,
        budget as any,
        guardrails as any,
      );

      const state = {
        isPicture: true,
        orgId: 'org-3',
        pictureStorage: { storeArtifact: true },
        content: [{ prompt: 'will fail' }, { prompt: 'second' }],
      } as any;

      const result = await svc.generatePictures(state);

      expect(result.content[0].image).toBeUndefined();
    });
  });

  describe('start', () => {
    const body = {
      research: 'Write about AI trends',
      isPicture: false,
      format: 'one_short' as const,
      tone: 'company' as const,
    };

    it('creates a graph invocation with streamEvents', async () => {
      const result = await service.start('org-99', body);

      expect(budget.checkBudget).toHaveBeenCalledWith('agent', 'org-99', 'openai', { checkOnly: true });
      expect(Array.isArray(result)).toBe(true);
    });

    it('rejects up-front when the org budget is exceeded, before any model call', async () => {
      budget.checkBudget.mockResolvedValueOnce({ allowed: false, reason: 'Daily cap reached' });

      await expect(service.start('org-broke', body)).rejects.toThrow('Daily cap reached');
      expect(aiModelProvider.langchainModel).not.toHaveBeenCalled();
    });

    it('builds the full graph with all nodes', () => {
      const state = AgentGraphService.state();

      expect(state).toBeDefined();
    });
  });

  describe('state machine', () => {
    it('state() returns a graph with channels configuration', () => {
      const state = AgentGraphService.state();

      expect(state).toBeDefined();
    });
  });

  describe('findCategories', () => {
    it('fetches existing categories and calls _getModel', async () => {
      const state = { fresearch: 'AI research text', orgId: 'org-1', messages: [] } as any;

      const result = await service.findCategories(state);

      expect(postsService.findAllExistingCategories).toHaveBeenCalled();
      expect(aiModelProvider.langchainModel).toHaveBeenCalledWith('generator', 'org-1');
    });
  });

  describe('findPopularPosts', () => {
    it('fetches popular posts based on category and topic', async () => {
      const state = {
        category: 'Tech',
        topic: 'AI',
        orgId: 'org-1',
      } as any;

      const result = await service.findPopularPosts(state);

      expect(postsService.findPopularPosts).toHaveBeenCalledWith('Tech', 'AI');
      expect(result.popularPosts).toBeDefined();
    });
  });

  describe('uploadPictures', () => {
    it('never uses fallback upload when picture storage is disabled', async () => {
      const state = {
        orgId: 'org-1',
        userId: 'user-1',
        pictureStorage: {
          storeArtifact: false,
          skipReason: 'storage-plan' as const,
        },
        content: [{ content: 'Post text', image: 'https://cdn.example.com/img.png' }],
      } as any;

      const result = await service.uploadPictures(state);

      expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
      expect(mockUploadAdapter.uploadSimple).not.toHaveBeenCalled();
      expect(mockStorageService.assertWithinQuota).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
      expect(result.content).toEqual(state.content);
    });

    it('uploads images and calls fileService.saveFile', async () => {
      const state = {
        orgId: 'org-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;

      const result = await service.uploadPictures(state);

      expect(mockUploadAdapter.uploadSimple).toHaveBeenCalledWith('https://cdn.example.com/img.png');
      expect(mockUploadAdapter.readFile).toHaveBeenCalledWith(
        'https://storage.example.com/uploaded.png',
      );
      expect(mockStorageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 12);
      expect(fileService.saveFile).toHaveBeenCalledWith(
        'org-1',
        'uploaded.png',
        'https://storage.example.com/uploaded.png',
        undefined,
        undefined,
        12,
        { saveAttemptKey: expect.stringMatching(/^[0-9a-f-]{36}$/) },
      );
      expect(result.content[0].image).toEqual({
        id: 'uploaded-file-id-123',
        name: 'uploaded.png',
        path: '/uploads/uploaded.png',
      });
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('leaves one persistent in-app notice linking to the saved picture', async () => {
      const state = {
        orgId: 'org-1',
        userId: 'user-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;

      await service.uploadPictures(state);

      expect(notificationService.notify).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'Generated picture ready',
        message: 'Your generated picture "uploaded.png" was saved to Files.',
        link: '/files?highlight=uploaded-file-id-123',
        metadata: {
          fileIds: ['uploaded-file-id-123'],
          operation: 'generator',
        },
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    });

    it('sends one aggregate notice for multiple saved pictures', async () => {
      (fileService.saveFile as any)
        .mockResolvedValueOnce({
          id: 'file-1',
          name: 'first.png',
          path: '/uploads/first.png',
        })
        .mockResolvedValueOnce({
          id: 'file-2',
          name: 'second.png',
          path: '/uploads/second.png',
        });
      const state = {
        orgId: 'org-1',
        userId: 'user-1',
        content: [
          { image: 'https://cdn.example.com/one.png' },
          { image: 'https://cdn.example.com/two.png' },
        ],
      } as any;

      await service.uploadPictures(state);

      expect(notificationService.notify).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Generated pictures ready',
          message: '2 generated pictures for your post were saved to Files.',
          link: '/files?highlight=file-1',
          metadata: { fileIds: ['file-1', 'file-2'], operation: 'generator' },
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
        })
      );
    });

    it('does not notify when no picture was saved', async () => {
      mockUploadAdapter.uploadSimple.mockRejectedValueOnce(new Error('Upload failed'));
      const state = {
        orgId: 'org-1',
        userId: 'user-1',
        content: [{ image: 'bad-url' }],
      } as any;

      await service.uploadPictures(state);

      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('still returns the uploaded pictures when the notice fails', async () => {
      notificationService.notify.mockRejectedValueOnce(new Error('notification down'));
      const state = {
        orgId: 'org-1',
        userId: 'user-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;

      const result = await service.uploadPictures(state);

      expect(result.content[0].image.id).toBe('uploaded-file-id-123');
    });

    it('removes the stored object and rethrows when the upload is over quota', async () => {
      const state = {
        orgId: 'org-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;
      const quotaError = new HttpException('Hosted storage limit reached', 402);
      mockStorageService.assertWithinQuota.mockRejectedValueOnce(quotaError);

      await expect(service.uploadPictures(state)).rejects.toBe(quotaError);

      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(mockUploadAdapter.removeFile).toHaveBeenCalledWith(
        'https://storage.example.com/uploaded.png',
      );
    });

    it('removes the stored object and rethrows when the save fails with 402', async () => {
      const state = {
        orgId: 'org-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;
      const quotaError = new HttpException('Hosted storage limit reached', 402);
      fileService.saveFile.mockRejectedValueOnce(quotaError);

      await expect(service.uploadPictures(state)).rejects.toBe(quotaError);

      expect(mockUploadAdapter.removeFile).toHaveBeenCalledWith(
        'https://storage.example.com/uploaded.png',
      );
    });

    it('keeps the committed row and object when saveFile rejects after commit', async () => {
      const committed = {
        id: 'committed-file-id',
        name: 'uploaded.png',
        path: '/uploads/uploaded.png',
      };
      (fileService.saveFile as any).mockRejectedValueOnce(
        new Error('response lost after commit'),
      );
      (fileService.findBySaveAttemptKey as any).mockResolvedValueOnce(committed);
      const state = {
        orgId: 'org-1',
        userId: 'user-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;

      const result = await service.uploadPictures(state);

      const saveAttemptKey = (fileService.saveFile as any).mock.calls[0][6]
        .saveAttemptKey;
      expect(fileService.findBySaveAttemptKey).toHaveBeenCalledWith(
        'org-1',
        saveAttemptKey,
      );
      expect(mockUploadAdapter.removeFile).not.toHaveBeenCalled();
      expect(result.content[0].image).toEqual(committed);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: { fileIds: ['committed-file-id'], operation: 'generator' },
        }),
      );
    });

    it('keeps the uploaded object when the reconciliation lookup is inconclusive', async () => {
      (fileService.saveFile as any).mockRejectedValueOnce(new Error('db down'));
      (fileService.findBySaveAttemptKey as any).mockRejectedValueOnce(
        new Error('lookup failed'),
      );
      const state = {
        orgId: 'org-1',
        content: [{ image: 'https://cdn.example.com/img.png' }],
      } as any;

      const result = await service.uploadPictures(state);

      expect(mockUploadAdapter.removeFile).not.toHaveBeenCalled();
      expect(result.content[0].image).toBe('https://cdn.example.com/img.png');
    });

    it('skips entries without an image', async () => {
      const state = {
        orgId: 'org-2',
        content: [{ noImage: true }],
      } as any;

      const result = await service.uploadPictures(state);

      expect(mockUploadAdapter.uploadSimple).not.toHaveBeenCalled();
      expect(result.content[0].image).toBeUndefined();
    });

    it('handles upload errors gracefully', async () => {
      mockUploadAdapter.uploadSimple.mockRejectedValueOnce(new Error('Upload failed'));

      const state = {
        orgId: 'org-3',
        content: [{ image: 'bad-url' }],
      } as any;

      const result = await service.uploadPictures(state);

      expect(result.content[0].image).toBe('bad-url');
    });
  });

  describe('fixArray', () => {
    it('wraps single content in array for one_short format', async () => {
      const state = {
        format: 'one_short',
        content: { content: 'Single post' },
      } as any;

      const result = await service.fixArray(state);

      expect(result.content).toEqual([{ content: 'Single post' }]);
    });

    it('wraps single content in array for one_long format', async () => {
      const state = {
        format: 'one_long',
        content: { content: 'Long post' },
      } as any;

      const result = await service.fixArray(state);

      expect(result.content).toEqual([{ content: 'Long post' }]);
    });

    it('returns empty object for thread formats', async () => {
      const state = {
        format: 'thread_short',
        content: [{ content: 'Post 1' }, { content: 'Post 2' }],
      } as any;

      const result = await service.fixArray(state);

      expect(result).toEqual({});
    });
  });

  describe('isGeneratePicture', () => {
    it('returns "generate-picture" when isPicture is true', async () => {
      const state = { isPicture: true, orgId: 'org-1' } as any;

      const result = await service.isGeneratePicture(state);

      expect(result).toBe('generate-picture');
    });

    it('returns "post-time" when isPicture is false', async () => {
      const state = { isPicture: false, orgId: 'org-1' } as any;

      const result = await service.isGeneratePicture(state);

      expect(result).toBe('post-time');
    });
  });

  describe('postDateTime', () => {
    it('calls postsService.findFreeDateTime with orgId', async () => {
      const state = { orgId: 'org-42' } as any;

      const result = await service.postDateTime(state);

      expect(postsService.findFreeDateTime).toHaveBeenCalledWith('org-42');
      expect(result.date).toBeInstanceOf(Date);
    });
  });

  // 1.2 — the run resolves its primary provider once so the start() gate targets
  // the right provider cap. Spend recording itself lives in the langchain model
  // wrapper (AIModelProvider._wrapLangchainModelWithBudget) — recording here too
  // would double-log tokens/cost into AISpendLog.
  describe('gate resolution (1.2)', () => {
    it('resolves the provider once via resolveConfigForScope in start()', async () => {
      await service.start('org-99', {
        research: 'x',
        isPicture: false,
        format: 'one_short',
        tone: 'company',
      } as any);

      expect(aiModelProvider.resolveConfigForScope).toHaveBeenCalledWith(
        'generator',
        'org-99'
      );
    });
  });

  // 2.1 — output guardrail redaction return value is applied, not discarded.
  describe('guardrail redaction (2.1)', () => {
    it('applies redacted content back onto every generated item', async () => {
      guardrails.checkOutput.mockResolvedValue('[REDACTED]');
      const invoke = vi.fn().mockResolvedValue({
        content: [{ content: 'raw pii' }, { content: 'more pii' }],
      });
      (ChatPromptTemplate.fromTemplate as any).mockReturnValueOnce({
        pipe: () => ({ invoke }),
      });

      const state = {
        orgId: 'o',
        isPicture: false,
        format: 'thread_short',
        tone: 'company',
        hook: 'h',
        messages: [{ content: 'req' }],
        fresearch: '',
      } as any;

      const result = await service.generateContent(state);

      expect(result.content[0].content).toBe('[REDACTED]');
      expect(result.content[1].content).toBe('[REDACTED]');
    });

    it('applies redaction to the generated hook', async () => {
      guardrails.checkOutput.mockResolvedValue('[REDACTED-HOOK]');
      const invoke = vi.fn().mockResolvedValue({ hook: 'raw hook' });
      (ChatPromptTemplate.fromTemplate as any).mockReturnValueOnce({
        pipe: () => ({ invoke }),
      });

      const state = {
        orgId: 'o',
        tone: 'company',
        popularPosts: [{ hook: 'x' }],
        messages: [{ content: 'req' }],
        fresearch: '',
      } as any;

      const result = await service.generateHook(state);

      expect(result.hook).toBe('[REDACTED-HOOK]');
    });

    it('block-mode: a throwing checkOutput aborts generateContent', async () => {
      guardrails.checkOutput.mockRejectedValueOnce(new Error('blocked by policy'));
      const invoke = vi.fn().mockResolvedValue({ content: { content: 'bad' } });
      (ChatPromptTemplate.fromTemplate as any).mockReturnValueOnce({
        pipe: () => ({ invoke }),
      });

      const state = {
        orgId: 'o',
        isPicture: false,
        format: 'one_short',
        tone: 'company',
        hook: 'h',
        messages: [{ content: 'req' }],
        fresearch: '',
      } as any;

      await expect(service.generateContent(state)).rejects.toThrow('blocked by policy');
    });
  });
});
