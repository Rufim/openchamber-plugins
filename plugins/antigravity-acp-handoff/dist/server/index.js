import { Plugin } from "@opencode/plugin/effect";
import { Effect, Stream } from "effect";
import { ACP_PROVIDER_ID, extractCodeModeCatalog, extractUserInstructions, sanitizeForAcpModel, sanitizeForNonAcpModel } from "./history-sanitizer.js";
import { AcpRpc } from "./rpc.js";
import { SessionBridgeManager } from "./session-bridge.js";
function buildModelEntries(models) {
    return models.map((m)=>({
            id: m.id,
            modelID: m.id,
            providerID: ACP_PROVIDER_ID,
            type: "chat",
            family: m.family ?? m.id,
            name: m.name,
            package: "aisdk:antigravity-acp",
            capabilities: {
                tools: true,
                input: [
                    "text",
                    "image"
                ],
                output: [
                    "text"
                ]
            },
            variants: m.variants.map((v)=>({
                    id: v.id
                })),
            time: {
                released: 0
            },
            cost: [],
            status: "active",
            enabled: true,
            limit: {
                context: 1048576,
                output: 65536
            }
        }));
}
export default Plugin.define({
    id: ACP_PROVIDER_ID,
    effect: (ctx)=>Effect.gen(function*() {
            const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
                onCatalogChanged: ()=>{
                    Effect.runFork(ctx.provider.reload().pipe(Effect.catch(()=>Effect.void)));
                }
            });
            yield* Effect.addFinalizer(()=>Effect.promise(()=>bridge.disposeAll()));
            const cacheStatus = yield* Effect.promise(()=>bridge.loadCachedModels());
            yield* ctx.provider.transform((editor)=>{
                if (editor.get(ACP_PROVIDER_ID)) {
                    editor.remove(ACP_PROVIDER_ID);
                }
                editor.add({
                    info: {
                        id: ACP_PROVIDER_ID,
                        name: "Antigravity (ACP)",
                        activation: "enabled",
                        package: "aisdk:antigravity-acp"
                    },
                    models: buildModelEntries(bridge.getModels())
                });
            });
            yield* ctx.aisdk.hook("sdk", (input)=>Effect.sync(()=>{
                    input.sdk = {
                        languageModel: (id)=>bridge.createLanguageModel(id)
                    };
                }), {
                providerID: ACP_PROVIDER_ID
            });
            yield* ctx.aisdk.hook("language", (input)=>Effect.sync(()=>{
                    const id = String(input.model.modelID ?? input.model.id);
                    input.language = bridge.createLanguageModel(id);
                }), {
                providerID: ACP_PROVIDER_ID
            });
            yield* ctx.session.hook("context", (input)=>Effect.sync(()=>{
                    if (input.model.providerID === ACP_PROVIDER_ID) {
                        sanitizeForAcpModel(input.messages);
                        const isAuxiliaryAgent = input.agent === "compaction" || input.agent === "title";
                        if (!isAuxiliaryAgent) {
                            const codeModeCatalog = extractCodeModeCatalog(input.system);
                            const userInstructions = extractUserInstructions(input.system);
                            bridge.updateContextSnapshot(input.sessionID, {
                                systemText: userInstructions,
                                agent: input.agent,
                                tools: input.tools,
                                codeModeCatalog
                            });
                            input.system = [];
                        }
                    } else {
                        sanitizeForNonAcpModel(input.messages, String(input.model.providerID ?? ""));
                    }
                }));
            yield* ctx.session.hook("model.request", (input)=>Effect.sync(()=>{
                    input.headers["x-opencode-session-id"] = input.sessionID;
                    input.headers["x-opencode-request-kind"] = input.kind;
                    input.headers["x-opencode-agent"] = input.agent;
                    input.headers["x-opencode-variant"] = input.model.variant ?? "";
                }), {
                providerID: ACP_PROVIDER_ID
            });
            yield* ctx.rpc.register(AcpRpc, {
                getState: (input)=>{
                    const { sessionID } = input;
                    return Effect.sync(()=>bridge.getState(sessionID));
                },
                setMode: (input)=>{
                    const { sessionID, mode } = input;
                    return Effect.promise(()=>bridge.setMode(sessionID, mode));
                },
                setCodeMode: (input)=>{
                    const { sessionID, codeModeEnabled } = input;
                    return Effect.promise(()=>bridge.setCodeMode(sessionID, codeModeEnabled));
                },
                resetSession: (input)=>{
                    const { sessionID } = input;
                    return Effect.promise(()=>bridge.resetSession(sessionID));
                },
                warmSession: (input)=>{
                    const { sessionID } = input;
                    return Effect.promise(()=>bridge.warmSession(sessionID));
                },
                reloadModels: ()=>Effect.gen(function*() {
                        const { models } = yield* Effect.promise(()=>bridge.refreshModels({
                                force: true
                            }));
                        yield* ctx.provider.reload();
                        return {
                            modelCount: models.length
                        };
                    }).pipe(Effect.orDie)
            });
            if (cacheStatus.stale) {
                yield* Effect.forkScoped(Effect.promise(()=>bridge.refreshModelsInBackground()).pipe(Effect.catch(()=>Effect.void)));
            }
            yield* Effect.forkScoped(ctx.event.subscribe({
                types: [
                    "session.execution.interrupted",
                    "session.execution.failed",
                    "session.deleted"
                ]
            }).pipe(Stream.runForEach((evt)=>{
                const sid = evt?.data?.sessionID;
                if (typeof sid !== "string" || sid.length === 0 || !bridge.hasSession(sid)) {
                    return Effect.void;
                }
                return Effect.promise(async ()=>{
                    try {
                        if (evt.type === "session.deleted") {
                            await bridge.forgetSession(sid);
                            return;
                        }
                        await bridge.handleInterrupt(sid, evt.type === "session.execution.interrupted" ? "Interrupted by user" : "Session execution failed");
                    } catch  {}
                });
            }), Effect.catch(()=>Effect.void)));
            yield* Effect.logInfo("Antigravity ACP plugin loaded", {
                directory: ctx.location.directory,
                models: bridge.getModels().length
            });
        }).pipe(Effect.orDie)
});
