import { createElement } from "react";
import type { AgentVM } from "../../model/crew.js";
import { cn } from "../ui/primitives.js";

const PREFIX_ENDS_SEP = /[:/\s·–—-]$/;
const SHORT_STARTS_SEP = /^[:/\s·–—-]/;

export function AgentName(props: { readonly agent: Pick<AgentVM, "name" | "display">; readonly className?: string }) {
  const { display, name } = props.agent;
  const prefixNode = display.prefix ? createElement("span", { className: "pre" }, display.prefix) : null;
  const needsSep = Boolean(display.prefix) && !PREFIX_ENDS_SEP.test(display.prefix!) && !SHORT_STARTS_SEP.test(display.short);
  const sepNode = needsSep ? createElement("span", { className: "mx-1 text-subtle/55", "aria-hidden": true }, "·") : null;
  return createElement("span", { title: name, className: cn("crew-nm", props.className) }, prefixNode, sepNode, display.short);
}
