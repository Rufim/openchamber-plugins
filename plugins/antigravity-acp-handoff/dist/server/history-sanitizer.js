export const ACP_PROVIDER_ID = "antigravity-acp";
export const UNSAFE_INTERNAL_SIGNATURE = /\bsession_move\b|tools\.opencode\./i;
export const API_ERROR_ABORT_PATTERN = /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i;
export const STREAM_API_ERROR_ABORT_PATTERN = /(?:^|\n)\s*(?:API error \(attempt \d+(?:\/\d+)?\)|Individual quota reached|(?:Error|Upstream error|Request failed|RPC error)\b[^\n]*(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|\(code 429\)|\(code 403\)))/i;
export const STREAM_TRANSIENT_ERROR_PATTERN = /(?:^|\n)\s*⚠\s*(?:NOT_FOUND|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|ABORTED)\s*\(code (?:404|500|502|503|504)\)\s*:/i;
const ALLOWED_INSTRUCTION_KEYS = new Set([
    "core/instructions",
    "core/skill-guidance",
    "core/mcp-guidance",
    "core/codemode"
]);
function truncateText(text, maxLen = 6000) {
    if (text.length <= maxLen) return text;
    return `${text.slice(0, maxLen)}\n... [truncated ${text.length - maxLen} chars]`;
}
function stringifyCompact(value, maxLen = 2000) {
    if (typeof value === "string") return truncateText(value, maxLen);
    try {
        return truncateText(JSON.stringify(value), maxLen);
    } catch  {
        return truncateText(String(value), maxLen);
    }
}
function summarizeToolResultValue(result) {
    if (!result || typeof result !== "object") return stringifyCompact(result);
    if (result.type === "content" && Array.isArray(result.value)) {
        return result.value.map((item)=>item?.type === "text" ? String(item.text ?? "") : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`).join("\n");
    }
    if ("value" in result) return stringifyCompact(result.value, 6000);
    return stringifyCompact(result, 6000);
}
export function sanitizeForNonAcpModel(messages, providerID) {
    for(let i = 0; i < messages.length; i++){
        const msg = messages[i];
        if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
        let changed = false;
        const nextContent = [];
        for (const part of msg.content){
            if (!part || typeof part !== "object") {
                nextContent.push(part);
                continue;
            }
            if (part.type === "compaction") {
                const replaysNatively = providerID === "claude-code" && part.provider === "claude-code";
                if (!replaysNatively) {
                    changed = true;
                    nextContent.push({
                        type: "text",
                        text: part.text ? `[Prior conversation summary]\n${String(part.text)}` : "[Prior conversation checkpoint]"
                    });
                    continue;
                }
            }
            if (part.type === "effort" && providerID !== "claude-code") {
                changed = true;
                continue;
            }
            const isAcpHosted = (part.type === "tool-call" || part.type === "tool-result") && part.providerExecuted === true && (Boolean(part.providerMetadata?.[ACP_PROVIDER_ID]) || String(part.name ?? "").startsWith("acp_"));
            if (isAcpHosted) {
                changed = true;
                if (part.type === "tool-call") {
                    nextContent.push({
                        type: "text",
                        text: `[Antigravity tool call \`${part.name}\`: ${stringifyCompact(part.input, 1200)}]`
                    });
                } else {
                    nextContent.push({
                        type: "text",
                        text: `[Antigravity tool \`${part.name}\` result: ${summarizeToolResultValue(part.result)}]`
                    });
                }
                continue;
            }
            nextContent.push(part);
        }
        if (changed) {
            const merged = mergeAdjacentTextParts(nextContent);
            messages[i] = merged.length > 0 ? {
                ...msg,
                content: merged
            } : {
                ...msg,
                content: [
                    {
                        type: "text",
                        text: "[Antigravity turn completed]"
                    }
                ]
            };
        }
    }
}
export function sanitizeForAcpModel(messages) {
    for(let i = 0; i < messages.length; i++){
        const msg = messages[i];
        if (!msg || !Array.isArray(msg.content)) continue;
        let changed = false;
        const nextContent = [];
        for (const part of msg.content){
            if (!part || typeof part !== "object") {
                nextContent.push(part);
                continue;
            }
            if (part.type === "compaction") {
                changed = true;
                nextContent.push({
                    type: "text",
                    text: part.text ? `[Prior conversation summary]\n${String(part.text)}` : "[Prior conversation checkpoint]"
                });
                continue;
            }
            if (part.type === "effort") {
                changed = true;
                continue;
            }
            if (part.type === "media" && part.media?.source?.type === "ref") {
                changed = true;
                nextContent.push({
                    type: "text",
                    text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]`
                });
                continue;
            }
            nextContent.push(part);
        }
        if (changed) {
            const merged = mergeAdjacentTextParts(nextContent);
            messages[i] = msg.role === "assistant" && merged.length === 0 ? {
                ...msg,
                content: [
                    {
                        type: "text",
                        text: "[Prior assistant step]"
                    }
                ]
            } : {
                ...msg,
                content: merged
            };
        }
    }
}
function mergeAdjacentTextParts(parts) {
    const out = [];
    for (const part of parts){
        const prev = out[out.length - 1];
        if (part?.type === "text" && prev?.type === "text" && !part.providerMetadata && !prev.providerMetadata) {
            out[out.length - 1] = {
                ...prev,
                text: `${prev.text}\n${part.text}`
            };
        } else {
            out.push(part);
        }
    }
    return out;
}
export function extractToolResultsFromPrompt(prompt, expectedCallIds) {
    const results = new Map();
    for(let i = prompt.length - 1; i >= 0; i--){
        const msg = prompt[i];
        if (msg.role !== "tool" && msg.role !== "assistant") continue;
        for (const part of msg.content){
            if (part.type !== "tool-result") continue;
            if (!expectedCallIds.has(part.toolCallId) || results.has(part.toolCallId)) continue;
            results.set(part.toolCallId, formatToolResultOutput(part.output));
        }
        if (results.size >= expectedCallIds.size) break;
    }
    return results;
}
export function extractTrailingUserMessages(prompt) {
    let assistantIndex = -1;
    for(let i = prompt.length - 1; i >= 0; i--){
        if (prompt[i].role === "assistant") {
            assistantIndex = i;
            break;
        }
    }
    if (assistantIndex < 0) {
        return {
            assistantIndex: -1,
            messages: []
        };
    }
    const messages = [];
    for(let i = assistantIndex + 1; i < prompt.length; i++){
        const msg = prompt[i];
        if (msg.role !== "user") continue;
        const parts = [];
        for (const part of msg.content){
            if (part.type === "text") {
                const cleaned = part.text.replace(/<system-update>\s*<\/system-update>/g, "").trim();
                if (cleaned) parts.push(cleaned);
            } else if (part.type === "file") {
                const mime = part.mediaType || "application/octet-stream";
                if (mime.startsWith("image/")) {
                    parts.push(`[attached image: ${mime}]`);
                } else {
                    const name = part.filename || "attachment";
                    parts.push(`[attached file: ${name} (${mime})]`);
                }
            }
        }
        const text = parts.join("\n").trim();
        if (text) messages.push(text);
    }
    return {
        assistantIndex,
        messages
    };
}
function formatToolResultOutput(output) {
    switch(output.type){
        case "text":
            return {
                text: output.value,
                isError: false
            };
        case "json":
            return {
                text: JSON.stringify(output.value),
                isError: false
            };
        case "error-text":
            return {
                text: output.value,
                isError: true
            };
        case "error-json":
            return {
                text: JSON.stringify(output.value),
                isError: true
            };
        case "execution-denied":
            return {
                text: output.reason ? `Tool execution denied: ${output.reason}` : "Tool execution denied",
                isError: true
            };
        case "content":
            {
                const text = output.value.map((c)=>{
                    if (c.type === "text") return c.text;
                    if (c.type === "file-data" || c.type === "image-data") {
                        const fname = "filename" in c ? c.filename : undefined;
                        return `[Attachment ${c.mediaType}${fname ? `: ${fname}` : ""}]`;
                    }
                    if (c.type === "file-url" || c.type === "image-url") {
                        return `[Attachment URL: ${c.url}]`;
                    }
                    return "[Attachment]";
                }).join("\n");
                return {
                    text,
                    isError: false
                };
            }
        default:
            return {
                text: stringifyCompact(output),
                isError: false
            };
    }
}
function hasAcpMarker(msg) {
    if (msg.role !== "assistant") return false;
    const msgOpts = msg.providerOptions;
    if (msgOpts && ACP_PROVIDER_ID in msgOpts) return true;
    const msgMeta = msg.providerMetadata;
    if (msgMeta && ACP_PROVIDER_ID in msgMeta) return true;
    return msg.content.some((part)=>{
        if (!part || typeof part !== "object") return false;
        const partOpts = part.providerOptions;
        if (partOpts && ACP_PROVIDER_ID in partOpts) return true;
        const partMeta = part.providerMetadata;
        return !!(partMeta && ACP_PROVIDER_ID in partMeta);
    });
}
function formatMessageForCatchUp(msg) {
    if (msg.role === "system") return "";
    const chunks = [];
    for (const part of msg.content){
        if (part.type === "text") {
            if (part.text.trim()) chunks.push(part.text);
        } else if (part.type === "file") {
            chunks.push(`[file ${part.mediaType}${part.filename ? ` ${part.filename}` : ""}]`);
        } else if (part.type === "tool-call") {
            chunks.push(`[tool-call ${part.toolName}(${stringifyCompact(part.input, 800)})]`);
        } else if (part.type === "tool-result") {
            const formatted = formatToolResultOutput(part.output);
            chunks.push(`[tool-result ${part.toolName}${formatted.isError ? " ERROR" : ""}: ${truncateText(formatted.text, 2000)}]`);
        }
    }
    if (chunks.length === 0) return "";
    return `[${msg.role.toUpperCase()}]: ${chunks.join("\n")}`;
}
function fileDataToBase64(data) {
    if (data instanceof Uint8Array) {
        return Buffer.from(data).toString("base64");
    }
    if (typeof data === "string") {
        if (data.startsWith("data:")) {
            const match = /^data:[^,]*;base64,(.*)$/s.exec(data);
            if (!match) return undefined;
            const payload = match[1];
            if (!payload || payload.length === 0) return undefined;
            if (/\s/.test(payload)) return undefined;
            if (payload.length % 4 !== 0) return undefined;
            if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined;
            return payload;
        }
        if (isInlineBase64(data)) return data;
        return undefined;
    }
    return undefined;
}
const KNOWN_PATH_PREFIXES = [
    "/tmp/",
    "/var/",
    "/home/",
    "/Users/",
    "/etc/",
    "/usr/",
    "/opt/",
    "./",
    "../",
    "~/"
];
function isInlineBase64(data) {
    if (data.length < 32 || data.length % 4 !== 0) return false;
    if (/\s/.test(data)) return false;
    if (data.includes("://")) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) return false;
    if (data.includes("\\")) return false;
    for (const prefix of KNOWN_PATH_PREFIXES){
        if (data.startsWith(prefix)) return false;
    }
    if (data.startsWith("/") && !data.startsWith("/9j/")) {
        const rest = data.slice(1);
        if (rest.includes("/")) {
            const segments = data.split("/").filter(Boolean);
            if (segments.length >= 2 && segments.every((seg)=>/^[A-Za-z0-9_.\-]+$/.test(seg)) && !/[+=]/.test(data)) {
                return false;
            }
        }
    }
    return /^[A-Za-z0-9+/]*={0,2}$/.test(data);
}
export function buildAcpPromptBlocks(prompt, options) {
    const nonSystem = prompt.filter((m)=>m.role !== "system");
    if (nonSystem.length === 0) {
        return [
            {
                type: "text",
                text: "Continue."
            }
        ];
    }
    let lastAcpIdx = -1;
    if (!options?.forceFullHistory) {
        for(let i = nonSystem.length - 1; i >= 0; i--){
            if (hasAcpMarker(nonSystem[i])) {
                lastAcpIdx = i;
                break;
            }
        }
    }
    const unseen = nonSystem.slice(lastAcpIdx + 1);
    if (unseen.length === 0) {
        const tail = nonSystem[nonSystem.length - 1];
        const fallback = formatMessageForCatchUp(tail);
        return [
            {
                type: "text",
                text: fallback || "Continue."
            }
        ];
    }
    let lastUserIdx = unseen.length - 1;
    while(lastUserIdx >= 0 && unseen[lastUserIdx].role !== "user"){
        lastUserIdx--;
    }
    const priorMsgs = lastUserIdx > 0 ? unseen.slice(0, lastUserIdx) : lastUserIdx < 0 ? unseen : [];
    const currentUserMsg = lastUserIdx >= 0 ? unseen[lastUserIdx] : undefined;
    const blocks = [];
    const catchUpLines = priorMsgs.map(formatMessageForCatchUp).filter(Boolean);
    if (catchUpLines.length > 0) {
        blocks.push({
            type: "text",
            text: `<conversation_context_from_other_models>\n${catchUpLines.join("\n\n")}\n</conversation_context_from_other_models>\n`
        });
    }
    if (currentUserMsg && currentUserMsg.role === "user") {
        for (const part of currentUserMsg.content){
            if (part.type === "text") {
                if (part.text.length > 0) {
                    blocks.push({
                        type: "text",
                        text: part.text
                    });
                }
            } else if (part.type === "file") {
                const b64 = fileDataToBase64(part.data);
                if (part.mediaType.startsWith("image/") && b64) {
                    blocks.push({
                        type: "image",
                        data: b64,
                        mimeType: part.mediaType
                    });
                } else {
                    blocks.push({
                        type: "text",
                        text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`
                    });
                }
            }
        }
    }
    if (blocks.length === 0) {
        blocks.push({
            type: "text",
            text: "Continue."
        });
    }
    return blocks;
}
function appendUserMessageBlocks(msg, blocks) {
    for (const part of msg.content){
        if (part.type === "text") {
            if (part.text.length > 0) {
                blocks.push({
                    type: "text",
                    text: part.text
                });
            }
        } else if (part.type === "file") {
            const b64 = fileDataToBase64(part.data);
            if (part.mediaType.startsWith("image/") && b64) {
                blocks.push({
                    type: "image",
                    data: b64,
                    mimeType: part.mediaType
                });
            } else {
                blocks.push({
                    type: "text",
                    text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`
                });
            }
        }
    }
}
function splitTrailingUserBatch(nonSystem) {
    let lastUserIdx = nonSystem.length - 1;
    while(lastUserIdx >= 0 && nonSystem[lastUserIdx].role !== "user"){
        lastUserIdx--;
    }
    if (lastUserIdx < 0) {
        return {
            priorMsgs: nonSystem,
            trailingUsers: []
        };
    }
    let firstTrailingUserIdx = lastUserIdx;
    while(firstTrailingUserIdx > 0 && (nonSystem[firstTrailingUserIdx - 1].role === "user" || isLocalStatusMessage(nonSystem[firstTrailingUserIdx - 1]))){
        firstTrailingUserIdx--;
    }
    const trailingUsers = [];
    for(let i = firstTrailingUserIdx; i <= lastUserIdx; i++){
        const m = nonSystem[i];
        if (m.role === "user") trailingUsers.push(m);
    }
    return {
        priorMsgs: nonSystem.slice(0, firstTrailingUserIdx),
        trailingUsers
    };
}
export function buildThinAcpPromptBlocks(prompt) {
    const nonSystem = prompt.filter((m)=>m.role !== "system");
    if (nonSystem.length === 0) {
        return [
            {
                type: "text",
                text: "Continue."
            }
        ];
    }
    const { trailingUsers } = splitTrailingUserBatch(nonSystem);
    const blocks = [];
    for (const userMsg of trailingUsers){
        appendUserMessageBlocks(userMsg, blocks);
    }
    if (blocks.length === 0) {
        blocks.push({
            type: "text",
            text: "Continue."
        });
    }
    return blocks;
}
export function hasNonAcpAssistantHistory(prompt) {
    for (const msg of prompt){
        if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (msg.content.length === 0) continue;
        if (!hasAcpMarker(msg)) return true;
    }
    return false;
}
export function isLocalStatusMessage(msg) {
    const check = (holder)=>{
        if (!holder || typeof holder !== "object") return false;
        const meta = holder.providerMetadata?.[ACP_PROVIDER_ID] ?? holder.providerOptions?.[ACP_PROVIDER_ID];
        return !!meta && typeof meta === "object" && meta.localStatus === true;
    };
    if (check(msg)) return true;
    if (check(msg.providerOptions)) return true;
    if (check(msg.providerMetadata)) return true;
    const content = msg.content;
    if (Array.isArray(content)) {
        for (const part of content){
            if (!part || typeof part !== "object") continue;
            if (check(part)) return true;
        }
    }
    return false;
}
export function hasUnseenNonAcpAssistantHistory(prompt) {
    const nonSystem = prompt.filter((m)=>m.role !== "system");
    if (nonSystem.length === 0) return false;
    let lastAcpIdx = -1;
    for(let i = nonSystem.length - 1; i >= 0; i--){
        const msg = nonSystem[i];
        if (isLocalStatusMessage(msg)) continue;
        if (hasAcpMarker(nonSystem[i])) {
            lastAcpIdx = i;
            break;
        }
    }
    const unseen = nonSystem.slice(lastAcpIdx + 1);
    for (const msg of unseen){
        if (isLocalStatusMessage(msg)) continue;
        if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (msg.content.length === 0) continue;
        if (!hasAcpMarker(msg)) return true;
    }
    return false;
}
export const TEXT_ONLY_HANDOFF_HEADER = "Historical conversation context (plain text only; not a new request; tool calls and results are summarized as text, native tool/reasoning state is not replayed):";
const HANDOFF_TRUNCATION_MARKER = "\n... [truncated]";
function extractHistoryText(msg) {
    const chunks = [];
    for (const part of msg.content){
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
            chunks.push(part.text.trim());
        } else if (part.type === "tool-call") {
            chunks.push(`[tool-call ${part.toolName}(${stringifyCompact(part.input, 800)})]`);
        } else if (part.type === "tool-result") {
            const formatted = formatToolResultOutput(part.output);
            chunks.push(`[tool-result ${part.toolName}${formatted.isError ? " ERROR" : ""}: ${truncateText(formatted.text, 1200)}]`);
        } else if (part.type === "file") {
            chunks.push(`[file ${part.mediaType}${part.filename ? ` ${part.filename}` : ""}]`);
        }
    }
    return chunks.join("\n").trim();
}
export function buildTextOnlyHandoffPromptBlocks(prompt, options) {
    const maxChars = options?.maxChars ?? 48_000;
    const nonSystem = prompt.filter((m)=>m.role !== "system");
    if (nonSystem.length === 0) {
        return [
            {
                type: "text",
                text: "Continue."
            }
        ];
    }
    const { priorMsgs, trailingUsers } = splitTrailingUserBatch(nonSystem);
    const lines = [];
    for (const msg of priorMsgs){
        if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") continue;
        if (isLocalStatusMessage(msg)) continue;
        const text = extractHistoryText(msg);
        if (!text) continue;
        const label = msg.role === "user" ? "[Historical user]" : msg.role === "tool" ? "[Historical tool]" : "[Historical assistant]";
        lines.push(`${label}: ${text}`);
    }
    const framingOverhead = TEXT_ONLY_HANDOFF_HEADER.length;
    const budget = Math.max(0, maxChars - framingOverhead);
    let total = lines.reduce((sum, l)=>sum + l.length + 2, 0);
    while(lines.length > 1 && total > budget){
        const dropped = lines.shift();
        total -= dropped.length + 2;
    }
    if (lines.length === 1 && lines[0].length + 2 > budget) {
        if (budget <= HANDOFF_TRUNCATION_MARKER.length + 2) {
            lines.length = 0;
        } else {
            lines[0] = `${lines[0].slice(0, budget - HANDOFF_TRUNCATION_MARKER.length - 2)}${HANDOFF_TRUNCATION_MARKER}`;
        }
    }
    const blocks = [];
    if (lines.length > 0) {
        blocks.push({
            type: "text",
            text: `${TEXT_ONLY_HANDOFF_HEADER}\n${lines.join("\n\n")}\n`
        });
    }
    for (const userMsg of trailingUsers){
        appendUserMessageBlocks(userMsg, blocks);
    }
    if (blocks.length === 0) {
        blocks.push({
            type: "text",
            text: "Continue."
        });
    }
    return blocks;
}
export function buildAuxiliaryAcpPromptBlocks(prompt, options) {
    const blocks = [];
    const systemTexts = [];
    for (const msg of prompt){
        if (msg.role !== "system") continue;
        if (typeof msg.content === "string" && msg.content.trim()) {
            systemTexts.push(msg.content.trim());
        }
    }
    if (systemTexts.length > 0) {
        blocks.push({
            type: "text",
            text: systemTexts.join("\n\n")
        });
    }
    const nonSystem = prompt.filter((m)=>m.role !== "system");
    if (nonSystem.length === 0) {
        if (blocks.length === 0) blocks.push({
            type: "text",
            text: "Continue."
        });
        return blocks;
    }
    const { priorMsgs, trailingUsers } = splitTrailingUserBatch(nonSystem);
    const historyBlocks = priorMsgs.length > 0 ? buildTextOnlyHandoffPromptBlocks(prompt, {
        maxChars: options?.maxHistoryChars ?? 96_000
    }) : (()=>{
        const b = [];
        for (const userMsg of trailingUsers)appendUserMessageBlocks(userMsg, b);
        return b;
    })();
    blocks.push(...historyBlocks);
    return blocks.length > 0 ? blocks : [
        {
            type: "text",
            text: "Continue."
        }
    ];
}
const JIRA_KEY_RE = /\b([A-Z]{2,10}-\d+)\b/g;
const NON_ISSUE_KEY_PREFIXES = new Set([
    "UTF",
    "SHA",
    "HTTP",
    "ISO",
    "RFC",
    "TLS",
    "AES",
    "RSA",
    "MD",
    "ES",
    "EC",
    "TCP",
    "UDP",
    "SSL",
    "CSS",
    "HTML",
    "JSON",
    "XML",
    "SQL",
    "API",
    "SDK",
    "CLI",
    "CPU",
    "GPU",
    "RAM",
    "SSD",
    "USB"
]);
function findIssueKey(text) {
    for (const m of text.matchAll(JIRA_KEY_RE)){
        const key = m[1];
        const prefix = key.split("-")[0];
        if (!NON_ISSUE_KEY_PREFIXES.has(prefix)) return key;
    }
    return null;
}
const TITLE_HANDOFF_RE = /^\s*\[Historical (?:user|assistant)\]|^\s*\[tool-call\b|Historical conversation context \(plain text only/i;
const ATTACHED_CONTEXT_PREFIX_RE = /^The user attached this context to their first message:/i;
const TITLE_WRAPPER_LINE_RE = /^\s*(?:Reply with (?:only )?(?:the|a different) title\b.*|Generate a (?:concise |short )?title\b.*|The following is the text to summarize:?|Here is (?:the first message of the conversation|the conversation so far):?|Current title:.*|<\/?(?:conversation|context|message)>|You name coding sessions\b.*)$/i;
function cleanTitleCandidate(raw) {
    const lines = raw.split(/\r?\n/).map((line)=>line.trim()).filter((line)=>line.length > 0 && !TITLE_WRAPPER_LINE_RE.test(line));
    let text = lines.join(" ");
    text = text.replace(/```[\s\S]*?```/g, " ").replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1").replace(/https?:\/\/\S+/g, " ").replace(/(?:~\/|\/(?:home|Users|tmp|var|etc|usr|opt)\/)[^\s"'`]+/g, " ").replace(/@[\w./-]+/g, " ").replace(/[`*_#>"'«»]/g, " ").replace(/\s+/g, " ").trim();
    return text;
}
function extractContextTitle(contextText) {
    const m = /"title"\s*:\s*"([^"\n]{2,160})"/.exec(contextText);
    return m ? m[1].trim() : "";
}
function clampTitle(text, maxLen = 60) {
    const trimmed = text.replace(/[\s.,;:!?-]+$/g, "").trim();
    if (trimmed.length <= maxLen) return trimmed;
    const cut = trimmed.slice(0, maxLen);
    const lastSpace = cut.lastIndexOf(" ");
    const result = lastSpace >= Math.floor(maxLen * 0.5) ? cut.slice(0, lastSpace) : cut;
    return result.replace(/[\s.,;:!?-]+$/g, "").trim();
}
function sentenceCase(text) {
    if (!text) return text;
    return text.charAt(0).toUpperCase() + text.slice(1);
}
export function synthesizeTitleFromPrompt(prompt) {
    const primaryParts = [];
    const contextParts = [];
    for (const msg of prompt){
        if (msg.role !== "user") continue;
        for (const part of msg.content){
            if (part.type !== "text" || typeof part.text !== "string") continue;
            const text = part.text.trim();
            if (!text || TITLE_HANDOFF_RE.test(text)) continue;
            if (ATTACHED_CONTEXT_PREFIX_RE.test(text) || /^Source control change request context/i.test(text)) {
                contextParts.push(text);
            } else {
                primaryParts.push(text);
            }
        }
    }
    const allText = [
        ...primaryParts,
        ...contextParts
    ].join("\n");
    const issueKey = findIssueKey(allText);
    let candidate = cleanTitleCandidate(primaryParts.join("\n"));
    if (candidate.length < 3 && contextParts.length > 0) {
        const ctxTitle = extractContextTitle(contextParts.join("\n"));
        if (ctxTitle) candidate = cleanTitleCandidate(ctxTitle);
    }
    if (issueKey) {
        candidate = candidate.replace(new RegExp(`\\b${issueKey}\\b`, "g"), " ").replace(/^[\s:/—–-]+/, "").replace(/\s+/g, " ").trim();
    }
    const words = candidate.split(" ").filter(Boolean).slice(0, 6);
    const topic = sentenceCase(words.join(" "));
    if (issueKey && topic) {
        return clampTitle(`${issueKey} — ${topic}`, 60);
    }
    if (issueKey) {
        return issueKey;
    }
    if (topic) {
        return clampTitle(topic, 60);
    }
    return "New session";
}
export function stripUnsafeInternalLines(text) {
    return text.split(/\r?\n/).filter((line)=>!UNSAFE_INTERNAL_SIGNATURE.test(line)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function stripInternalOpencodeNamespace(codemodeText) {
    const lines = codemodeText.split(/\r?\n/);
    const kept = [];
    let skippingNamespace = false;
    for (const line of lines){
        if (skippingNamespace) {
            if (line.startsWith("  ") || line.startsWith("\t")) {
                continue;
            }
            skippingNamespace = false;
        }
        if (/^- opencode(?:\b|[(:])/.test(line)) {
            skippingNamespace = true;
            continue;
        }
        if (UNSAFE_INTERNAL_SIGNATURE.test(line)) {
            continue;
        }
        kept.push(line);
    }
    return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function extractCodeModeCatalog(systemParts) {
    if (!Array.isArray(systemParts)) return "";
    const sections = [];
    for (const part of systemParts){
        const entries = part?.metadata?.experimental?.instructions;
        if (Array.isArray(entries)) {
            for (const entry of entries){
                if (entry?.key !== "core/codemode") continue;
                const rawText = typeof entry?.text === "string" ? entry.text.trim() : "";
                if (rawText) sections.push(rawText);
            }
            continue;
        }
        const text = typeof part === "string" ? part.trim() : typeof part?.text === "string" ? part.text.trim() : "";
        if (text && /Code Mode/i.test(text) && /\btools\./.test(text)) {
            sections.push(text);
        }
    }
    return sections.join("\n\n").trim();
}
export function extractUserInstructions(systemParts) {
    if (!Array.isArray(systemParts)) return "";
    const sections = [];
    for (const part of systemParts){
        const entries = part?.metadata?.experimental?.instructions;
        if (Array.isArray(entries)) {
            for (const entry of entries){
                if (entry?.key !== "core/instructions") continue;
                const rawText = typeof entry?.text === "string" ? entry.text.trim() : "";
                if (rawText) sections.push(rawText);
            }
            continue;
        }
        const text = typeof part === "string" ? part.trim() : typeof part?.text === "string" ? part.text.trim() : "";
        if (text && /^Instructions from:/im.test(text)) {
            sections.push(text);
        }
    }
    return sections.join("\n\n").trim();
}
export function extractSafeAcpContext(systemParts) {
    const sections = [];
    for (const part of systemParts){
        const entries = part?.metadata?.experimental?.instructions;
        if (!Array.isArray(entries)) continue;
        for (const entry of entries){
            const key = typeof entry?.key === "string" ? entry.key : "";
            if (!ALLOWED_INSTRUCTION_KEYS.has(key)) continue;
            const rawText = typeof entry?.text === "string" ? entry.text : "";
            if (!rawText.trim()) continue;
            const sectionText = key === "core/codemode" ? stripInternalOpencodeNamespace(rawText) : rawText.trim();
            if (sectionText) {
                sections.push(sectionText);
            }
        }
    }
    if (sections.length === 0) return "";
    return stripUnsafeInternalLines(sections.join("\n\n"));
}
export function isSyntheticRestartAfterError(prompt) {
    const nonSystem = prompt.filter((m)=>m.role !== "system");
    if (nonSystem.length === 0) return false;
    const last = nonSystem[nonSystem.length - 1];
    if (last.role !== "user") return false;
    const lastText = last.content.filter((p)=>p.type === "text" && typeof p.text === "string").map((p)=>p.text).join("\n");
    if (!lastText.includes("The server restarted while you were working.")) return false;
    for(let i = nonSystem.length - 2; i >= 0; i--){
        const msg = nonSystem[i];
        if (msg.role !== "assistant") continue;
        const assistantText = msg.content.filter((p)=>p.type === "text" && typeof p.text === "string").map((p)=>p.text).join("\n");
        return assistantText.includes("Antigravity ACP halted") || API_ERROR_ABORT_PATTERN.test(assistantText);
    }
    return false;
}
