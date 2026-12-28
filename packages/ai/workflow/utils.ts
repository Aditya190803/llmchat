import { TaskParams, TypedEventEmitter } from '@repo/orchestrator';
import { Geo } from '@vercel/functions';
import {
    CoreMessage,
    extractReasoningMiddleware,
    generateObject as generateObjectAi,
    streamText,
    ToolSet,
} from 'ai';
import { format } from 'date-fns';
import { ZodSchema } from 'zod';
import { AI_GATEWAY_BASE_URL, getLanguageModel } from '../providers';
import { isImageGenerationModel } from '@repo/shared/config';
import { WorkflowEventSchema } from './flow';
import { generateErrorMessage } from './tasks/utils';
import { hasTinyfish, tinyfishSearch } from './tinyfish';

export type ChunkBufferOptions = {
    threshold?: number;
    breakOn?: string[];
    onFlush: (chunk: string, fullText: string) => void;
};

export class ChunkBuffer {
    private buffer = '';
    private fullText = '';
    private threshold?: number;
    private breakPatterns: string[];
    private onFlush: (chunk: string, fullText: string) => void;

    constructor(options: ChunkBufferOptions) {
        this.threshold = options.threshold;
        this.breakPatterns = options.breakOn || ['\n\n', '.', '!', '?'];
        this.onFlush = options.onFlush;
    }

    add(chunk: string): void {
        this.fullText += chunk;
        this.buffer += chunk;

        const shouldFlush =
            (this.threshold && this.buffer.length >= this.threshold) ||
            this.breakPatterns.some(pattern => chunk.includes(pattern) || chunk.endsWith(pattern));

        if (shouldFlush) {
            this.flush();
        }
    }

    flush(): void {
        if (this.buffer.length > 0) {
            this.onFlush(this.buffer, this.fullText);
            this.buffer = '';
        }
    }

    end(): void {
        this.flush();
        this.fullText = '';
    }
}

export const generateText = async ({
    prompt,
    model,
    onChunk,
    messages,
    onReasoning,
    tools,
    onToolCall,
    onToolResult,
    signal,
    toolChoice = 'auto',
    maxSteps = 2,
}: {
    prompt: string;
    model: string;
    onChunk?: (chunk: string, fullText: string) => void;
    messages?: CoreMessage[];
    onReasoning?: (chunk: string, fullText: string) => void;
    tools?: ToolSet;
    onToolCall?: (toolCall: any) => void;
    onToolResult?: (toolResult: any) => void;
    signal?: AbortSignal;
    toolChoice?: 'auto' | 'none' | 'required';
    maxSteps?: number;
}) => {
    try {
        if (signal?.aborted) {
            throw new Error('Operation aborted');
        }

        const middleware = extractReasoningMiddleware({
            tagName: 'think',
            separator: '\n',
        });

        const selectedModel = getLanguageModel(model, middleware);
        const { fullStream } = !!messages?.length
            ? streamText({
                  system: prompt,
                  model: selectedModel,
                  messages,
                  tools,
                  maxSteps,
                  toolChoice: toolChoice as any,
                  abortSignal: signal,
              })
            : streamText({
                  prompt,
                  model: selectedModel,
                  tools,
                  maxSteps,
                  toolChoice: toolChoice as any,
                  abortSignal: signal,
              });
        let fullText = '';
        let reasoning = '';

        for await (const chunk of fullStream) {
            if (signal?.aborted) {
                throw new Error('Operation aborted');
            }

            if (chunk.type === 'text-delta') {
                fullText += chunk.textDelta;
                onChunk?.(chunk.textDelta, fullText);
            }
            if (chunk.type === 'reasoning') {
                reasoning += chunk.textDelta;
                onReasoning?.(chunk.textDelta, reasoning);
            }
            if (chunk.type === 'tool-call') {
                onToolCall?.(chunk);
            }
            if (chunk.type === ('tool-result' as any)) {
                onToolResult?.(chunk);
            }

            if (chunk.type === 'error') {
                console.error(chunk.error);
                return Promise.reject(chunk.error);
            }
        }
        return Promise.resolve(fullText);
    } catch (error) {
        console.error(error);
        return Promise.reject(error);
    }
};

export type GatewayImageResult = {
    text: string;
    images: Array<{ data: string; mimeType: string }>;
};

const toGatewayMessage = (message: CoreMessage) => ({
    role: message.role,
    content:
        typeof message.content === 'string'
            ? message.content
            : message.content.map(part => {
                  if (part.type === 'text') return { type: 'text', text: part.text };
                  if (part.type === 'image') {
                      const image = typeof part.image === 'string' ? part.image : '';
                      return { type: 'image_url', image_url: { url: image } };
                  }
                  return part;
              }),
});

export const generateGatewayImage = async ({
    model,
    prompt,
    messages,
    signal,
}: {
    model: string;
    prompt: string;
    messages?: CoreMessage[];
    signal?: AbortSignal;
}): Promise<GatewayImageResult> => {
    if (!isImageGenerationModel(model)) {
        throw new Error(`Model ${model} does not support image generation`);
    }

    const key = process.env.AI_GATEWAY_API_KEY;
    if (!key) throw new Error('AI_GATEWAY_API_KEY is not configured on the server');

    const response = await fetch(`${AI_GATEWAY_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${key}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            model,
            messages: [
                { role: 'system', content: 'Generate an image that matches the user request.' },
                ...(messages?.length
                    ? messages.map(toGatewayMessage)
                    : [{ role: 'user', content: prompt }]),
            ],
            modalities: ['text', 'image'],
            stream: false,
        }),
        signal,
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(payload?.error?.message || `Image generation failed (${response.status})`);
    }

    const message = payload?.choices?.[0]?.message;
    const imageParts = [
        ...(Array.isArray(message?.images) ? message.images : []),
        ...(Array.isArray(message?.content)
            ? message.content.filter((part: any) => part?.type === 'image_url')
            : []),
    ];
    const images = imageParts
        .map((image: any) => image?.image_url?.url || image?.url)
        .filter((url: unknown): url is string => typeof url === 'string')
        .map((data: string) => ({
            data: data.startsWith('data:') ? data : `data:image/png;base64,${data}`,
            mimeType: data.match(/^data:([^;]+);/)?.[1] || 'image/png',
        }));

    if (!images.length) {
        throw new Error('The image model returned no image. Please try again.');
    }

    return { text: typeof message?.content === 'string' ? message.content : '', images };
};

export const generateObject = async ({
    prompt,
    model,
    schema,
    messages,
    signal,
}: {
    prompt: string;
    model: string;
    schema: ZodSchema;
    messages?: CoreMessage[];
    signal?: AbortSignal;
}) => {
    try {
        if (signal?.aborted) {
            throw new Error('Operation aborted');
        }

        const selectedModel = getLanguageModel(model);
        const { object } = !!messages?.length
            ? await generateObjectAi({
                  system: prompt,
                  model: selectedModel,
                  schema,
                  messages,
                  abortSignal: signal,
              })
            : await generateObjectAi({
                  prompt,
                  model: selectedModel,
                  schema,
                  abortSignal: signal,
              });

        return JSON.parse(JSON.stringify(object));
    } catch (error) {
        console.error(error);
        return null;
    }
};

export type EventSchema<T extends Record<string, any>> = {
    [K in keyof T]: (current: T[K] | undefined) => T[K];
};

export class EventEmitter<T extends Record<string, any>> {
    private listeners: Map<string, ((data: any) => void)[]> = new Map();
    private state: Partial<T> = {};

    constructor(initialState?: Partial<T>) {
        this.state = initialState || {};
    }

    on(event: string, callback: (data: any) => void) {
        if (!this.listeners.has(event)) {
            this.listeners.set(event, []);
        }
        this.listeners.get(event)?.push(callback);
        return this;
    }

    off(event: string, callback: (data: any) => void) {
        const callbacks = this.listeners.get(event);
        if (callbacks) {
            const index = callbacks.indexOf(callback);
            if (index !== -1) {
                callbacks.splice(index, 1);
            }
        }
        return this;
    }

    emit(event: string, data: any) {
        const callbacks = this.listeners.get(event);
        if (callbacks) {
            callbacks.forEach(callback => callback(data));
        }
        return this;
    }

    getState(): Partial<T> {
        return { ...this.state };
    }

    updateState<K extends keyof T>(key: K, updater: (current: T[K] | undefined) => T[K]) {
        this.state[key] = updater(this.state[key]);
        return this;
    }
}

export function createEventManager<T extends Record<string, any>>(
    initialState?: Partial<T>,
    schema?: EventSchema<T>
) {
    const emitter = new EventEmitter<T>(initialState);

    return {
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
        emit: emitter.emit.bind(emitter),
        getState: emitter.getState.bind(emitter),
        update: <K extends keyof T>(
            key: K,
            value: T[K] | ((current: T[K] | undefined) => T[K])
        ) => {
            const updater =
                typeof value === 'function'
                    ? (value as (current: T[K] | undefined) => T[K])
                    : () => value;

            emitter.updateState(key, updater);
            emitter.emit('stateChange', {
                key,
                value: emitter.getState()[key],
            });
            return emitter.getState();
        },
    };
}

export const getHumanizedDate = () => {
    return format(new Date(), 'MMMM dd, yyyy, h:mm a');
};

export type SearchResultItem = { title: string; link: string; snippet: string };

/** Extract URLs a user pasted into their message. */
export const extractUrls = (text: string): string[] => {
    const matches = text?.match(/https?:\/\/[^\s<>()\[\]"']+/gi) || [];
    return Array.from(new Set(matches.map(url => url.replace(/[.,;:!?)]+$/, '')))).slice(0, 5);
};

const serperSearch = async (queries: string[], gl?: Geo): Promise<SearchResultItem[]> => {
    // `self` only exists on the edge runtime; touching it on Node threw
    // "self is not defined" and broke every web search.
    const apiKey =
        process.env.SERPER_API_KEY ||
        (typeof self !== 'undefined' ? ((self as any).SERPER_API_KEY as string) : '') ||
        '';
    if (!apiKey) return [];

    const raw = JSON.stringify(
        queries.slice(0, 3).map(query => ({ q: query, gl: gl?.country, location: gl?.city }))
    );

    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);
        const response = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
            body: raw,
            redirect: 'follow',
            signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (!response.ok) throw new Error(`SERP API responded with status: ${response.status}`);

        const batchResult = await response.json();
        const organicResultsLists =
            batchResult?.map((result: any) => result.organic?.slice(0, 10)) || [];
        const allOrganicResults = organicResultsLists.flat();
        const uniqueOrganicResults = allOrganicResults.filter(
            (result: any, index: number, self: any[]) =>
                index === self.findIndex((r: any) => r?.link === result?.link)
        );

        return uniqueOrganicResults.slice(0, 10).map((item: any) => ({
            title: item.title,
            link: item.link,
            snippet: item.snippet,
        }));
    } catch (error) {
        console.error('Serper search failed', error);
        return [];
    }
};

/** Keyless fallback so web search still works without a Serper key. */
const duckDuckGoSearch = async (queries: string[]): Promise<SearchResultItem[]> => {
    try {
        const { search, SafeSearchType } = await import('duck-duck-scrape');
        const batches = await Promise.all(
            queries.slice(0, 2).map(query =>
                search(query, { safeSearch: SafeSearchType.MODERATE }).catch(error => {
                    console.error('DuckDuckGo search failed', error);
                    return { results: [] as any[] };
                })
            )
        );
        const results = batches
            .flatMap(batch => batch.results || [])
            .map((item: any) => ({
                title: item.title,
                link: item.url,
                snippet: item.description,
            }));
        return results
            .filter(
                (result, index, all) =>
                    result.link && index === all.findIndex(other => other.link === result.link)
            )
            .slice(0, 10);
    } catch (error) {
        console.error('DuckDuckGo search unavailable', error);
        return [];
    }
};

/**
 * Web search providers in order of preference: TinyFish (free tier, one key),
 * Serper, then keyless DuckDuckGo as a last resort.
 */
export const getSERPResults = async (
    queries: string[],
    gl?: Geo,
    purpose?: string
): Promise<SearchResultItem[]> => {
    if (hasTinyfish()) {
        const tinyfish = await tinyfishSearch(queries, gl, purpose);
        if (tinyfish.length) return tinyfish;
    }

    const serper = await serperSearch(queries, gl);
    if (serper.length) return serper;

    return duckDuckGoSearch(queries);
};

export const getWebPageContent = async (url: string, signal?: AbortSignal) => {
    try {
        if (signal?.aborted) return '';
        const result = await readURL(url, signal);
        const title = result?.title ? `# ${result.title}\n\n` : '';
        const description = result?.description
            ? `${result.description}\n\n ${result.markdown}\n\n`
            : '';
        const sourceUrl = result?.url ? `Source: [${result.url}](${result.url})\n\n` : '';
        const content = result?.markdown || '';

        if (!content) return '';

        return `${title}${description}${content}${sourceUrl}`;
    } catch (error) {
        console.error(error);
        return `No Result Found for ${url}`;
    }
};

const processContent = (content: string, maxLength: number = 10000): string => {
    if (!content) return '';

    const chunks = content.split('\n\n');
    let result = '';

    for (const chunk of chunks) {
        if ((result + chunk).length > maxLength) break;
        result += chunk + '\n\n';
    }

    return result.trim();
};

/** Tie `controller` to `signal` with one function so the listener can be removed. */
const followAbort = (controller: AbortController, signal?: AbortSignal) => {
    if (!signal) return () => {};
    const onAbort = () => {
        if (!controller.signal.aborted) controller.abort();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort);
    return () => signal.removeEventListener('abort', onAbort);
};

const fetchWithJina = async (url: string, signal?: AbortSignal): Promise<TReaderResult> => {
    const combined = new AbortController();
    const stopCaller = followAbort(combined, signal);
    const stopTimeout = followAbort(combined, AbortSignal.timeout(15000));
    try {
        const response = await fetch(`https://r.jina.ai/${url}`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${process.env.JINA_API_KEY}`,
                Accept: 'application/json',
                'X-Engine': 'browser',
                // 'X-Md-Link-Style': 'referenced',
                'X-No-Cache': 'true',
                'X-Retain-Images': 'none',
                'X-Return-Format': 'markdown',
                'X-Robots-Txt': 'JinaReader',
                // 'X-With-Links-Summary': 'true',
            },
            signal: combined.signal,
        });

        if (!response.ok) {
            throw new Error(`Jina API responded with status: ${response.status}`);
        }

        const data = await response.json();

        if (!data.data?.content) {
            return { success: false, error: 'No content found' };
        }

        return {
            success: true,
            title: data.data.title,
            description: data.data.description,
            url: data.data.url,
            markdown: processContent(data.data.content),
            source: 'jina',
        };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    } finally {
        stopCaller();
        stopTimeout();
    }
};

export const readURL = async (url: string, signal?: AbortSignal): Promise<TReaderResult> => {
    try {
        if (signal?.aborted) return { success: false, error: 'Aborted' };
        if (process.env.JINA_API_KEY) {
            return await fetchWithJina(url, signal);
        } else {
            console.log('No Jina API key found');
        }

        return { success: false };
    } catch (error) {
        console.error('Error in readURL:', error);
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
};

export const processWebPages = async (
    results: Array<{ link: string; title: string }>,
    signal?: AbortSignal,
    options = { batchSize: 4, maxPages: 8, timeout: 30000 }
) => {
    const processedResults: Array<{ title: string; link: string; content: string }> = [];
    const timeoutSignal = AbortSignal.timeout(options.timeout);
    const combinedSignal = new AbortController();
    const stopParent = followAbort(combinedSignal, signal);
    const stopTimeout = followAbort(combinedSignal, timeoutSignal);

    try {
        const startTime = Date.now();

        for (let i = 0; i < results.length; i += options.batchSize) {
            if (processedResults.length >= options.maxPages) break;
            if (combinedSignal.signal.aborted) break;
            if (Date.now() - startTime > options.timeout) break;

            const batch = results.slice(i, i + options.batchSize);
            const batchPromises = batch.map(result =>
                getWebPageContent(result.link, combinedSignal.signal)
                    .then(content => ({
                        title: result.title,
                        link: result.link,
                        content,
                    }))
                    .catch(() => null)
            );

            const batchResults = await Promise.all(batchPromises);
            const validResults = batchResults.filter((r): r is NonNullable<typeof r> => r !== null);
            processedResults.push(...validResults);
        }

        return processedResults.slice(0, options.maxPages);
    } catch (error) {
        console.error('Error in processWebPages:', error);
        return processedResults.slice(0, options.maxPages);
    } finally {
        stopParent();
        stopTimeout();
    }
};

export const executeWebSearch = async (queries: string[], signal?: AbortSignal, gl?: Geo) => {
    if (signal?.aborted) {
        throw new Error('Operation aborted');
    }

    const flatQueries = queries.flat();
    const results = await getSERPResults(flatQueries, gl);
    const uniqueResults = results.filter(
        (result: { link: string }, index: number, self: { link: string }[]) =>
            index === self.findIndex((t: { link: string }) => t.link === result.link)
    );

    return uniqueResults;
};

export type TReaderResponse = {
    success: boolean;
    title: string;
    url: string;
    markdown: string;
    error?: string;
    source?: 'jina' | 'readability';
};

export type TReaderResult = {
    success: boolean;
    title?: string;
    url?: string;
    description?: string;
    markdown?: string;
    source?: 'jina' | 'readability';
    error?: string;
};

export const handleError = (error: Error, { context, events }: TaskParams) => {
    const errorMessage = generateErrorMessage(error);
    console.error('Task failed', error);

    events?.update('error', prev => ({
        ...prev,
        error: errorMessage,
        status: 'ERROR',
    }));

    return Promise.resolve({
        retry: false,
        result: 'error',
    });
};

export const sendEvents = (events?: TypedEventEmitter<WorkflowEventSchema>) => {
    const nextStepId = () => Object.keys(events?.getState('steps') || {}).length;

    const updateStep = (params: {
        stepId: number;
        text?: string;
        stepStatus: 'PENDING' | 'COMPLETED';
        subSteps: Record<string, { status: 'PENDING' | 'COMPLETED'; data?: any }>;
    }) => {
        const { stepId, text, stepStatus, subSteps } = params;
        events?.update('steps', prev => ({
            ...prev,
            [stepId]: {
                ...prev?.[stepId],
                id: stepId,
                text: text || prev?.[stepId]?.text,
                status: stepStatus,
                steps: {
                    ...prev?.[stepId]?.steps,
                    ...Object.entries(subSteps).reduce((acc, [key, value]) => {
                        return {
                            ...acc,
                            [key]: {
                                ...prev?.[stepId]?.steps?.[key],
                                ...value,
                                data: Array.isArray(value?.data)
                                    ? [...(prev?.[stepId]?.steps?.[key]?.data || []), ...value.data]
                                    : typeof value?.data === 'object'
                                      ? {
                                            ...(prev?.[stepId]?.steps?.[key]?.data || {}),
                                            ...value.data,
                                        }
                                      : !!value?.data
                                        ? value.data
                                        : prev?.[stepId]?.steps?.[key]?.data,
                            },
                        };
                    }, {}),
                },
            },
        }));
    };

    const addSources = (sources: any[]) => {
        events?.update('sources', prev => {
            const newSources = sources
                ?.filter((result: any) => !prev?.some(source => source.link === result.link))
                .map((result: any, index: number) => ({
                    title: result?.title,
                    link: result?.link,
                    snippet: result?.snippet,
                    index: index + (prev?.length || 1),
                }));
            return [...(prev || []), ...newSources];
        });
    };

    const updateAnswer = ({
        text,
        finalText,
        status,
    }: {
        text?: string;
        finalText?: string;
        status?: 'PENDING' | 'COMPLETED';
    }) => {
        events?.update('answer', prev => ({
            ...prev,
            text: text || prev?.text,
            finalText: finalText || prev?.finalText,
            status: status || prev?.status,
        }));
    };

    const updateStatus = (status: 'PENDING' | 'COMPLETED' | 'ERROR') => {
        events?.update('status', prev => status);
    };

    const updateObject = (object: any) => {
        events?.update('object', prev => object);
    };

    return { updateStep, addSources, updateAnswer, nextStepId, updateStatus, updateObject };
};
