export {
  acquireSharedWebGPUContext,
  getSharedWebGPUContextSync,
  getRenderCapabilities,
  useRenderCapabilities,
  useReducedMotionPreference,
  type RenderCapabilities,
  type RenderTier,
  type SharedWebGPUContext,
  type GPUAdapterLike,
  type GPUDeviceLike,
  type GPUBufferLike,
  type GPUCanvasContextLike,
  type GPULike,
} from "./capabilities.js";

export {
  RenderScheduler,
  renderScheduler,
  type QualityTier,
  type RenderQuality,
  type RenderBudget,
  type RenderSurfaceOptions,
  type RenderTaskHandle,
  type RenderSchedulerMetrics,
} from "./scheduler.js";

export {
  ProceduralCanvas,
  isDarkThemeActive,
  type ProceduralCanvasFrame,
  type ProceduralCanvasProps,
  type WebGPUCanvasInitContext,
} from "./ProceduralCanvas.js";

export {
  drawSynapticField2D,
  drawCompanionOptic2D,
  drawAcousticRibbon2D,
  usePointerGaze,
  type ConduitTone,
  type SynapticEdgeKind,
  type SynapticPoint,
  type SynapticFaultLineItem,
  type SynapticConduitItem,
  type SynapticNodeItem,
  type SynapticBridgeItem,
  type SynapticConvergenceSpec,
  type SynapticConduitSpec,
  type CompanionOpticSpec,
  type PointerGazeState,
  type AcousticRibbonPalette,
} from "./opticalField.js";

export {
  VOICE_SPECTRUM_BANDS,
  getVoiceTelemetry,
  subscribeVoiceTelemetry,
  publishVoiceTelemetry,
  resetVoiceTelemetry,
  useVoiceTelemetry,
  type VoiceTelemetrySnapshot,
} from "./voiceSpectrum.js";

export {
  SIGIL_UNIFORM_FLOATS,
  FULLSCREEN_QUAD_GLSL_VS,
  SIGIL_STAGE_GLSL_FS,
  SIGIL_STAGE_WGSL,
  oklchToRgb,
  oklchToCss,
  hueToSigilPalette,
  writeSigilUniforms,
  qualityTierToScale,
  compileWebGL2Program,
  drawSigilWebGL2,
  disposeWebGL2Program,
  renderSigilWebGL2To2D,
  renderSigilWebGPUTo2D,
  renderCompanionStage,
  type SdfVariant,
  type SdfMood,
  type SigilUniformState,
  type SigilPalette,
  type CompiledWebGL2Program,
  type CompanionStageUniforms,
} from "./shaders.js";
