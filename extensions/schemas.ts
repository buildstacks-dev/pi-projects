import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const memorySchema = Type.Object({
  slug: Type.String({ pattern: "^[a-z0-9-]+$" }),
  title: Type.String({ maxLength: 80 }),
  content: Type.String({ maxLength: 8000 }),
});
export const retireMemorySchema = Type.Object({ slug: Type.String({ pattern: "^[a-z0-9-]+$", description: "The note's file name without .md" }) });
export const RETIRE_MEMORY = "Take an outdated note out of project memory. Its contents are kept in memory/retired/, and saving them with update_memory brings the note back.";
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const artifactIds = Type.Optional(Type.Array(Type.String()));
export { StringEnum, Type };
