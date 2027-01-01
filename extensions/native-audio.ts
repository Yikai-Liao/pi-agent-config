import { createReadToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { audioSession, isMedia } from "./audio/core.ts";

export default function nativeAudio(pi: ExtensionAPI) {
  const readAudio = audioSession(pi);
  const original = createReadToolDefinition(process.cwd());
  pi.registerTool({
    ...original,
    defaultActive: false,
    description: original.description + " Also reads local audio or a video's audio track. Use start and duration in seconds for media, not offset/limit. Supply question for an audio specialist if needed.",
    promptGuidelines: [...(original.promptGuidelines ?? []),
      "Use read for local audio files when listening is needed. If audio or its analysis is already attached, use it directly."],
    parameters: Type.Object({
      ...original.parameters.properties,
      start: Type.Optional(Type.Number({ minimum: 0, description: "Audio start (seconds)" })),
      duration: Type.Optional(Type.Number({ minimum: 1, maximum: 60, description: "Audio length (seconds)" })),
      question: Type.Optional(Type.String({ description: "Audio question only; omit unrelated context" })),
    }),
    async execute(id, args, signal, update, ctx) {
      if (!isMedia(args.path)) {
        const autoResizeImages = pi.getSettings().images?.autoResize ?? true;
        const tool = autoResizeImages ? original : createReadToolDefinition(ctx.cwd, { autoResizeImages });
        return tool.execute(id, args, signal, update, ctx);
      }
      const path = args.path.replace(/^@/, "");
      const text = await readAudio(ctx, path, args.question, args.start, args.duration, signal);
      return { content: [{ type: "text", text }], structuredContent: text, details: {} };
    },
  });
}
