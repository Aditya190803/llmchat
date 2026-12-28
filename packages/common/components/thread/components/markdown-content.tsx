import { isValidUrl } from '@repo/shared/utils';
import { cn } from '@repo/ui';
import { memo, useContext, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from '../../code-block/code-block';
import { ErrorBoundary } from '../../error-boundary';
import { ErrorPlaceholder } from '../../error-placeholder';
import { LinkPreviewPopover } from '../../link-preview';
import { CitationProviderContext } from '../citation-provider';

export const markdownStyles = {
    'animate-fade-in prose prose-sm min-w-full': true,

    // Text styles
    'prose-p:font-normal prose-p:text-base prose-p:leading-[1.65rem]': true,
    'prose-headings:text-base prose-headings:font-medium ': true,
    'prose-h1:text-2xl prose-h1:font-medium ': true,
    'prose-h2:text-2xl prose-h2:font-medium ': true,
    'prose-h3:text-lg prose-h3:font-medium ': true,
    'prose-strong:font-medium prose-th:font-medium': true,

    'prose-li:text-muted-foreground prose-li:font-normal prose-li:leading-[1.65rem]': true,

    // Code styles
    'prose-code:font-mono prose-code:text-sm prose-code:font-normal': true,
    'prose-code:bg-secondary prose-code:border-border prose-code:border prose-code:rounded-lg prose-code:p-0.5':
        true,

    // Table styles
    'prose-table:border-border prose-table:border prose-table:rounded-lg prose-table:bg-background':
        true,

    // Table header
    'prose-th:text-sm prose-th:font-medium prose-th:text-muted-foreground prose-th:bg-tertiary prose-th:px-3 prose-th:py-1.5':
        true,

    // Table row
    'prose-tr:border-border prose-tr:border': true,

    // Table cell
    'prose-td:px-3 prose-td:py-2.5': true,

    // Theme
    'prose-prosetheme': true,
};

type MarkdownContentProps = {
    content: string;
    className?: string;
    shouldAnimate?: boolean;
    isCompleted?: boolean;
    isLast?: boolean;
};

export const removeIncompleteTags = (content: string) => {
    // A simpler approach that handles most cases:
    // 1. If the last < doesn't have a matching >, remove from that point onward
    const lastLessThan = content.lastIndexOf('<');
    if (lastLessThan !== -1) {
        const textAfterLastLessThan = content.substring(lastLessThan);
        if (!textAfterLastLessThan.includes('>')) {
            return content.substring(0, lastLessThan);
        }
    }

    return content;
};

// MDX parses HTML as JSX, so void tags like <br> must self-close or the whole
// chunk fails to compile. Code spans and fenced blocks are left untouched.
const selfCloseVoidTags = (content: string) =>
    content
        .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
        .map((part, i) =>
            i % 2 ? part : part.replace(/<(br|hr|img|wbr)\b([^>]*?)\s*\/?>/gi, '<$1$2 />')
        )
        .join('');

const mapOutsideCode = (content: string, transform: (part: string) => string) =>
    content
        .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
        .map((part, index) => (index % 2 ? part : transform(part)))
        .join('');

// New function to normalize content before serialization
export const normalizeContent = (content: string) => {
    // Only fix escaped newlines when the text has almost no real line breaks
    // (streaming artifact). Real markdown with real newlines passes through.
    const realBreaks = (content.match(/\n/g) || []).length;
    const unescaped =
        realBreaks < 3 && content.includes('\\n') ? content.replace(/\\n/g, '\n') : content;
    return selfCloseVoidTags(unescaped);
};

function linkifyCitations(markdown: string): string {
    const withGroups = markdown.replace(/\[(\d+(?:,\s*\d+)+)\](?!\()/g, match => {
        const numbers = match.match(/\d+/g) || [];
        return numbers.map(num => `[${num}](#cite-${num})`).join(' ');
    });
    return withGroups.replace(/\[(\d+)\](?!\()/g, '[$1](#cite-$1)');
}

function CitationMark({ index }: { index: string }) {
    const { getSourceByIndex } = useContext(CitationProviderContext);
    const source = getSourceByIndex(parseInt(index, 10));
    const url = source?.link;

    if (!url || !isValidUrl(url)) {
        return null;
    }

    return (
        <LinkPreviewPopover source={source}>
            <div className="bg-quaternary text-quaternary-foreground/50 hover:bg-brand group mx-0.5 inline-flex size-3.5 flex-row items-center justify-center gap-1 rounded-sm text-[10px] font-medium hover:text-white">
                {source?.index}
            </div>
        </LinkPreviewPopover>
    );
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
    const citation = href?.match(/^#cite-(\d+)$/);
    if (citation) {
        return <CitationMark index={citation[1]} />;
    }

    return <a href={href}>{children}</a>;
}

function MarkdownCode({
    inline,
    className,
    children,
}: {
    inline?: boolean;
    className?: string;
    children?: ReactNode;
}) {
    const text = String(children)
        .replace(/\n$/, '')
        .replace(/<FadeEffect \/>$/, '');
    const lang = /language-([\w-]+)/.exec(className || '')?.[1];
    if (inline || (!lang && !text.includes('\n'))) {
        return (
            <code className="border-brand/20 !bg-brand/10 text-brand rounded-md border px-1.5 py-0.5 font-mono text-sm">
                {text}
            </code>
        );
    }
    return <CodeBlock code={text} lang={lang || 'plaintext'} />;
}

const markdownComponents: Components = {
    a: MarkdownLink,
    code: MarkdownCode,
    pre: ({ children }) => <>{children}</>,
};

// Closed blocks stay mounted. Only the trailing block changes while text streams.
function splitStreamingBlocks(content: string): string[] {
    if (!content) return [];

    const lines = content.split('\n');
    const blocks: string[] = [];
    let current: string[] = [];
    let inFence = false;

    const flush = () => {
        const text = current.join('\n');
        if (text.trim()) blocks.push(text);
        current = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^```/.test(line.trim())) {
            inFence = !inFence;
            current.push(line);
            if (!inFence) flush();
            continue;
        }
        if (!inFence && line.trim() === '' && current.length) {
            let next = i + 1;
            while (next < lines.length && lines[next].trim() === '') next++;
            const nextLine = lines[next] ?? '';
            const prevLine = current[current.length - 1] ?? '';
            const continuesStructure = (value: string) =>
                /^\s*(?:[-*+]|\d+\.)\s/.test(value) || /^\s*>/.test(value) || /^\s*\|/.test(value);
            if (!continuesStructure(prevLine) && !continuesStructure(nextLine)) {
                flush();
                continue;
            }
        }
        current.push(line);
    }

    if (current.length) {
        const tail = current.join('\n');
        if (tail.trim()) blocks.push(tail);
    }
    return blocks;
}

const MarkdownBlock = memo(function MarkdownBlock({ content }: { content: string }) {
    return (
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
            {content}
        </ReactMarkdown>
    );
});

MarkdownBlock.displayName = 'MarkdownBlock';

export const MarkdownContent = memo(({ content, className, isCompleted }: MarkdownContentProps) => {
    const blocks = useMemo(() => {
        if (!content) return [];
        const normalized = normalizeContent(content);
        const safe = isCompleted ? normalized : removeIncompleteTags(normalized);
        const withCitations = mapOutsideCode(safe, linkifyCitations);
        return splitStreamingBlocks(withCitations);
    }, [content, isCompleted]);

    return (
        <div className={cn('', markdownStyles, className)}>
            {blocks.map((block, index) => (
                <ErrorBoundary fallback={<ErrorPlaceholder />} key={`md-${index}`}>
                    <MarkdownBlock content={block} />
                </ErrorBoundary>
            ))}
        </div>
    );
});

MarkdownContent.displayName = 'MarkdownContent';
