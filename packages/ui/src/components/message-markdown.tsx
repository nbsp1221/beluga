import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '@workspace/ui/components/code-block';
import { toast } from '@workspace/ui/components/toast';
import { useHighlightedCode } from '@workspace/ui/hooks/use-highlighted-code';
import { cn } from 'cn';
import { type Components, Streamdown, defaultComponents } from 'streamdown';

function FencedCode({ value, language }: { value: string; language: string }) {
  const lines = useHighlightedCode(value, language);
  const numberedLines = lines.map((content, position) => ({
    lineKey: `${language}:${position + 1}`,
    content,
  }));
  return (
    <CodeBlock>
      <CodeBlockHeader>
        <CodeBlockTitle>{language || 'Code'}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton
            value={value}
            className="touch-target"
            onCopyError={() => toast.add({ title: 'Could not copy code.' })}
          />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent lineNumbers>
        {numberedLines.map(({ lineKey, content }) => (
          <CodeBlockLine key={lineKey}>{content}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

const components: Components = {
  inlineCode: defaultComponents.code,
  code: ({ className, children }) => (
    <FencedCode
      value={typeof children === 'string' ? children : ''}
      language={className?.match(/\blanguage-(\S+)/)?.[1] ?? ''}
    />
  ),
};

const mediaElements = ['img', 'picture', 'audio', 'video', 'source'];

export function MessageMarkdown({
  text,
  streaming,
  className,
}: {
  text: string;
  streaming: boolean;
  className?: string;
}) {
  return (
    <Streamdown
      className={cn('min-w-0 text-sm leading-6', className)}
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      components={components}
      controls={false}
      skipHtml
      disallowedElements={mediaElements}
    >
      {text}
    </Streamdown>
  );
}
