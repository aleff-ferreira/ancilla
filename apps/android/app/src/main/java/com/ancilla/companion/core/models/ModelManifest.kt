package com.ancilla.companion.core.models

enum class ModelCategory {
    VAD,
    ASR,
    TTS,
    LLM,
}

enum class ModelArchiveKind {
    FILE,
    MULTI_FILE,
    TAR_BZ2,
}

data class ModelFileSpec(
    val relativePath: String,
    val url: String,
    val bytes: Long,
    val sha256: String,
)

data class ModelArtifactSpec(
    val id: String,
    val label: String,
    val description: String,
    val category: ModelCategory,
    val archiveKind: ModelArchiveKind,
    val installDirName: String,
    val required: Boolean,
    val recommendedDefault: Boolean,
    val minRamMb: Int,
    val license: String,
    val licenseUrl: String,
    val totalBytes: Long,
    val files: List<ModelFileSpec>,
    val expectedFiles: List<String>,
    val innerRootDir: String? = null,
    val asrModelType: String = "",
    val asrFeatureDim: Int = 80,
)

object ModelManifest {
    const val ID_SILERO_VAD = "silero-vad"
    const val ID_ZIPFORMER_EN_20M = "zipformer-en-20m"
    const val ID_ZIPFORMER_EN_2023_06 = "zipformer-en-2023-06-26"
    const val ID_NEMOTRON_ASR = "nemotron-3.5-asr-streaming"
    const val ID_SUPERTONIC_TTS = "supertonic-3-tts"
    const val ID_QWEN3_0_6B = "qwen3-0.6b-litertlm"
    const val ID_GEMMA4_E2B = "gemma-4-e2b-it-litertlm"

    val SILERO_VAD = ModelArtifactSpec(
        id = ID_SILERO_VAD,
        label = "Silero VAD",
        description = "Voice activity detector for speech onset, endpointing, and mid-sentence barge-in.",
        category = ModelCategory.VAD,
        archiveKind = ModelArchiveKind.FILE,
        installDirName = "silero-vad",
        required = true,
        recommendedDefault = true,
        minRamMb = 128,
        license = "MIT",
        licenseUrl = "https://github.com/snakers4/silero-vad/blob/master/LICENSE",
        totalBytes = 643_854L,
        files = listOf(
            ModelFileSpec(
                relativePath = "silero_vad.onnx",
                url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
                bytes = 643_854L,
                sha256 = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
            ),
        ),
        expectedFiles = listOf("silero_vad.onnx"),
    )

    val ZIPFORMER_EN_20M = ModelArtifactSpec(
        id = ID_ZIPFORMER_EN_20M,
        label = "Zipformer EN 20M (Compact ASR)",
        description = "Smaller int8 streaming English speech recognition (~44 MB) for constrained devices.",
        category = ModelCategory.ASR,
        archiveKind = ModelArchiveKind.MULTI_FILE,
        installDirName = "zipformer-en-20m",
        required = false,
        recommendedDefault = false,
        minRamMb = 512,
        license = "Apache-2.0",
        licenseUrl = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17",
        totalBytes = 43_649_301L,
        files = listOf(
            ModelFileSpec(
                relativePath = "encoder-epoch-99-avg-1.int8.onnx",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main/encoder-epoch-99-avg-1.int8.onnx",
                bytes = 42_845_182L,
                sha256 = "3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3",
            ),
            ModelFileSpec(
                relativePath = "decoder-epoch-99-avg-1.int8.onnx",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main/decoder-epoch-99-avg-1.int8.onnx",
                bytes = 539_499L,
                sha256 = "21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c",
            ),
            ModelFileSpec(
                relativePath = "joiner-epoch-99-avg-1.int8.onnx",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main/joiner-epoch-99-avg-1.int8.onnx",
                bytes = 259_572L,
                sha256 = "e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e",
            ),
            ModelFileSpec(
                relativePath = "tokens.txt",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main/tokens.txt",
                bytes = 5_048L,
                sha256 = "49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb",
            ),
        ),
        expectedFiles = listOf(
            "encoder-epoch-99-avg-1.int8.onnx",
            "decoder-epoch-99-avg-1.int8.onnx",
            "joiner-epoch-99-avg-1.int8.onnx",
            "tokens.txt",
        ),
        asrModelType = "zipformer",
        asrFeatureDim = 80,
    )

    val ZIPFORMER_EN_2023_06 = ModelArtifactSpec(
        id = ID_ZIPFORMER_EN_2023_06,
        label = "Zipformer EN 2023-06 (Streaming ASR)",
        description = "High-accuracy int8 streaming English Zipformer2 recognizer (~73 MB) for emulator and mobile CPU.",
        category = ModelCategory.ASR,
        archiveKind = ModelArchiveKind.MULTI_FILE,
        installDirName = "zipformer-en-2023-06-26",
        required = true,
        recommendedDefault = true,
        minRamMb = 768,
        license = "Apache-2.0",
        licenseUrl = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26",
        totalBytes = 72_654_782L,
        files = listOf(
            ModelFileSpec(
                relativePath = "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                bytes = 71_083_163L,
                sha256 = "563fde436d16cf7607cf408cd6b30909819d03162652ef389c2450ced3f45ac1",
            ),
            ModelFileSpec(
                relativePath = "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main/decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                bytes = 1_307_236L,
                sha256 = "98da299f471e38bb4e1a8df579b8cc9122d6039576a77e357b3c60f17dd83b02",
            ),
            ModelFileSpec(
                relativePath = "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                bytes = 259_335L,
                sha256 = "d944208d660d67c8d72cd2acaeac971fa5ceb8c80e76c1968148846fedd6e297",
            ),
            ModelFileSpec(
                relativePath = "tokens.txt",
                url = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main/tokens.txt",
                bytes = 5_048L,
                sha256 = "49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb",
            ),
        ),
        expectedFiles = listOf(
            "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
            "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
            "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
            "tokens.txt",
        ),
        asrModelType = "zipformer2",
        asrFeatureDim = 80,
    )

    val NEMOTRON_ASR = ModelArtifactSpec(
        id = ID_NEMOTRON_ASR,
        label = "Nemotron 3.5 Streaming ASR",
        description = "High-accuracy desktop-parity 160ms streaming English transducer (~475 MB).",
        category = ModelCategory.ASR,
        archiveKind = ModelArchiveKind.TAR_BZ2,
        installDirName = "nemotron-3.5-asr-streaming",
        required = false,
        recommendedDefault = false,
        minRamMb = 2048,
        license = "NVIDIA Open Model License",
        licenseUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models",
        totalBytes = 475_273_363L,
        files = listOf(
            ModelFileSpec(
                relativePath = "sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11.tar.bz2",
                url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11.tar.bz2",
                bytes = 475_273_363L,
                sha256 = "a81909a1780d84cff16d73c15e13e67d9d81d8839faf14870d507d8499f7a61a",
            ),
        ),
        expectedFiles = listOf(
            "encoder.int8.onnx",
            "decoder.int8.onnx",
            "joiner.int8.onnx",
            "tokens.txt",
        ),
        innerRootDir = "sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11",
        asrModelType = "",
        asrFeatureDim = 128,
    )

    val SUPERTONIC_TTS = ModelArtifactSpec(
        id = ID_SUPERTONIC_TTS,
        label = "Supertonic 3 Offline EN TTS",
        description = "Standalone natural neural English voice matching Ancilla desktop.",
        category = ModelCategory.TTS,
        archiveKind = ModelArchiveKind.TAR_BZ2,
        installDirName = "supertonic-3-tts",
        required = true,
        recommendedDefault = true,
        minRamMb = 512,
        license = "OpenRAIL-M",
        licenseUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models",
        totalBytes = 128_774_318L,
        files = listOf(
            ModelFileSpec(
                relativePath = "sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2",
                url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2",
                bytes = 128_774_318L,
                sha256 = "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427",
            ),
        ),
        expectedFiles = listOf(
            "duration_predictor.int8.onnx",
            "text_encoder.int8.onnx",
            "vector_estimator.int8.onnx",
            "vocoder.int8.onnx",
            "tts.json",
            "unicode_indexer.bin",
            "voice.bin",
        ),
        innerRootDir = "sherpa-onnx-supertonic-3-tts-int8-2026-05-11",
    )

    val QWEN3_0_6B = ModelArtifactSpec(
        id = ID_QWEN3_0_6B,
        label = "Qwen3 0.6B (LiteRT-LM)",
        description = "Fast on-device conversational LLM suited for emulator and Galaxy A55 5G.",
        category = ModelCategory.LLM,
        archiveKind = ModelArchiveKind.FILE,
        installDirName = "qwen3-0.6b-litertlm",
        required = true,
        recommendedDefault = true,
        minRamMb = 2048,
        license = "Apache-2.0",
        licenseUrl = "https://huggingface.co/litert-community/Qwen3-0.6B",
        totalBytes = 613_722_264L,
        files = listOf(
            ModelFileSpec(
                relativePath = "Qwen3-0.6B.litertlm",
                url = "https://huggingface.co/litert-community/Qwen3-0.6B/resolve/main/Qwen3-0.6B.litertlm",
                bytes = 613_722_264L,
                sha256 = "c5f39b4191926786c3e6668b62af4d6eb15248dfc7a5348252a9b406f33f2108",
            ),
        ),
        expectedFiles = listOf("Qwen3-0.6B.litertlm"),
    )

    val GEMMA4_E2B = ModelArtifactSpec(
        id = ID_GEMMA4_E2B,
        label = "Gemma 4 E2B IT (LiteRT-LM)",
        description = "Higher-capacity 2.59 GB on-device model recommended for Galaxy A55 5G (8 GB RAM).",
        category = ModelCategory.LLM,
        archiveKind = ModelArchiveKind.FILE,
        installDirName = "gemma-4-e2b-it-litertlm",
        required = false,
        recommendedDefault = false,
        minRamMb = 4096,
        license = "Apache-2.0",
        licenseUrl = "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm",
        totalBytes = 2_588_147_712L,
        files = listOf(
            ModelFileSpec(
                relativePath = "gemma-4-E2B-it.litertlm",
                url = "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
                bytes = 2_588_147_712L,
                sha256 = "181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c",
            ),
        ),
        expectedFiles = listOf("gemma-4-E2B-it.litertlm"),
    )

    val ALL: List<ModelArtifactSpec> = listOf(
        SILERO_VAD,
        ZIPFORMER_EN_20M,
        ZIPFORMER_EN_2023_06,
        NEMOTRON_ASR,
        SUPERTONIC_TTS,
        QWEN3_0_6B,
        GEMMA4_E2B,
    )

    val RECOMMENDED_PACK: List<ModelArtifactSpec> = ALL.filter { it.recommendedDefault }

    fun findById(id: String): ModelArtifactSpec? = ALL.firstOrNull { it.id == id }
}
