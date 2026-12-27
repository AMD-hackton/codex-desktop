import { memo } from "react";
import { AgentMessage } from "./AgentMessage";
import { CollabAgentCard } from "./CollabAgentCard";
import { CommandCard } from "./CommandCard";
import { CompactionDivider } from "./CompactionDivider";
import { DynamicToolCard } from "./DynamicToolCard";
import { FileChangeCard } from "./FileChangeCard";
import { HookPrompt } from "./HookPrompt";
import { ImageGenerationCard } from "./ImageGenerationCard";
import { ImageView } from "./ImageView";
import { McpToolCard } from "./McpToolCard";
import { PlanBlock } from "./PlanBlock";
import { ReasoningBlock } from "./ReasoningBlock";
import { ReviewBanner } from "./ReviewBanner";
import { SleepRow } from "./SleepRow";
import { SubAgentRow } from "./SubAgentRow";
import { ToolOutputBlock } from "./ToolOutputBlock";
import type { ThreadItemWithFallback } from "./ToolOutputBlock";
import { UnknownItem } from "./UnknownItem";
import { UserMessage } from "./UserMessage";
import { WebSearchCard } from "./WebSearchCard";

/**
 * Renders one protocol item. Every known variant has a component; anything the
 * server sends that this build does not know falls back to UnknownItem instead
 * of crashing the transcript. Memoised so streamed chunks only re-render the
 * item that changed: the store replaces `raw` on every delta rather than
 * mutating it, so reference equality is trustworthy here.
 */
export const ThreadItemView = memo(
  function ThreadItemView({
    item,
    streaming,
    cwd,
  }: {
    item: ThreadItemWithFallback;
    streaming?: boolean;
    cwd?: string | null;
  }) {
    switch (item.type) {
      case "userMessage":
        return <UserMessage item={item} cwd={cwd} />;
      case "agentMessage":
        return <AgentMessage item={item} streaming={streaming} cwd={cwd} />;
      case "reasoning":
        return <ReasoningBlock item={item} streaming={streaming} />;
      case "plan":
        return <PlanBlock item={item} />;
      case "commandExecution":
        return <CommandCard item={item} />;
      case "fileChange":
        return <FileChangeCard item={item} cwd={cwd} />;
      case "mcpToolCall":
        return <McpToolCard item={item} />;
      case "dynamicToolCall":
        return <DynamicToolCard item={item} />;
      case "collabAgentToolCall":
        return <CollabAgentCard item={item} />;
      case "subAgentActivity":
        return <SubAgentRow item={item} />;
      case "webSearch":
        return <WebSearchCard item={item} />;
      case "imageView":
        return <ImageView item={item} cwd={cwd} />;
      case "imageGeneration":
        return <ImageGenerationCard item={item} cwd={cwd} />;
      case "sleep":
        return <SleepRow item={item} streaming={streaming} />;
      case "hookPrompt":
        return <HookPrompt item={item} />;
      case "enteredReviewMode":
      case "exitedReviewMode":
        return <ReviewBanner item={item} cwd={cwd} />;
      case "contextCompaction":
        return <CompactionDivider item={item} />;
      case "functionCallOutput":
        return <ToolOutputBlock item={item} />;
      default:
        return <UnknownItem item={item as unknown as { type: string; [key: string]: unknown }} />;
    }
  },
  (prev, next) =>
    prev.item === next.item &&
    prev.streaming === next.streaming &&
    prev.cwd === next.cwd,
);
