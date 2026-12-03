import type { ImageSourcePropType } from "react-native";
import type { AgentKey } from "@citygo/contracts";
import support from "../assets/assistants/support.jpg";
import housing from "../assets/assistants/housing.jpg";
import jobSearch from "../assets/assistants/job-search.jpg";
import resumeBuilder from "../assets/assistants/resume-builder.jpg";
import digitalMentor from "../assets/assistants/digital-mentor.jpg";
import citygoIcon from "../../web/src/app/icon.png";

/** The same original, bundled portraits used by Web. No network image requests. */
export const assistantAssets: Record<AgentKey, ImageSourcePropType> = {
  support,
  housing,
  "job-search": jobSearch,
  "resume-builder": resumeBuilder,
  "digital-mentor": digitalMentor,
};

export const conversationAsset = (assistantKey?: AgentKey | null) =>
  assistantKey ? assistantAssets[assistantKey] : citygoIcon;
