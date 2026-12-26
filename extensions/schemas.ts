import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const memorySchema = Type.Object({
  slug: Type.String({ pattern: "^[a-z0-9-]+$" }),
  title: Type.String({ maxLength: 80 }),
  content: Type.String({ maxLength: 8000 }),
});
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const artifactIds = Type.Optional(Type.Array(Type.String()));
export { StringEnum, Type };
