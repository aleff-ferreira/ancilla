plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

val resolvedVersionName = (project.findProperty("androidVersionName") as? String)
    ?.trim()
    ?.removePrefix("v")
    ?.takeIf { it.isNotEmpty() }
    ?: "0.48.6"

val resolvedVersionCode = (project.findProperty("androidVersionCode") as? String)
    ?.trim()
    ?.toIntOrNull()
    ?: run {
        val parts = resolvedVersionName.split(".")
        val major = parts.getOrNull(0)?.toIntOrNull() ?: 0
        val minor = parts.getOrNull(1)?.toIntOrNull() ?: 48
        val patch = parts.getOrNull(2)?.toIntOrNull() ?: 6
        (major * 10_000 + minor * 100 + patch).coerceAtLeast(1)
    }

val releaseKeystorePath = System.getenv("ANCILLA_ANDROID_KEYSTORE_PATH")?.trim().orEmpty()
val releaseKeystorePassword = System.getenv("ANCILLA_ANDROID_KEYSTORE_PASSWORD").orEmpty()
val releaseKeyAlias = System.getenv("ANCILLA_ANDROID_KEY_ALIAS")?.trim().orEmpty()
val releaseKeyPassword = System.getenv("ANCILLA_ANDROID_KEY_PASSWORD").orEmpty()
val hasCustomReleaseKeystore = releaseKeystorePath.isNotEmpty() &&
    file(releaseKeystorePath).isFile &&
    releaseKeystorePassword.isNotEmpty() &&
    releaseKeyAlias.isNotEmpty() &&
    releaseKeyPassword.isNotEmpty()

android {
    namespace = "com.ancilla.companion"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.ancilla.companion"
        minSdk = 26
        targetSdk = 36
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName
        buildConfigField("boolean", "IS_CUSTOM_RELEASE_SIGNED", hasCustomReleaseKeystore.toString())

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    signingConfigs {
        if (hasCustomReleaseKeystore) {
            create("release") {
                storeFile = file(releaseKeystorePath)
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (hasCustomReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    packaging {
        jniLibs {
            useLegacyPackaging = false
            pickFirsts += listOf("**/libc++_shared.so")
        }
        resources {
            excludes += setOf("META-INF/INDEX.LIST", "META-INF/DEPENDENCIES")
        }
    }
}

val testSqliteJniConfig = configurations.create("testSqliteJniConfig") {
    isCanBeConsumed = false
    isCanBeResolved = true
}

val extractTestSqliteJni = tasks.register<Sync>("extractTestSqliteJni") {
    val osName = System.getProperty("os.name").lowercase()
    val nativeSubdir = when {
        osName.contains("win") -> "natives/windows_x64"
        osName.contains("mac") -> "natives/osx_arm64"
        System.getProperty("os.arch").lowercase().contains("aarch64") -> "natives/linux_arm64"
        else -> "natives/linux_x64"
    }
    from(
        testSqliteJniConfig.elements.map { locations ->
            locations.map { loc ->
                zipTree(loc.asFile).matching {
                    include("$nativeSubdir/*")
                }
            }
        },
    )
    eachFile {
        path = name
    }
    includeEmptyDirs = false
    into(layout.buildDirectory.dir("test-jniLibs"))
}

tasks.withType<Test>().configureEach {
    dependsOn(extractTestSqliteJni)
    val jniDirProvider = extractTestSqliteJni.map { it.destinationDir.absolutePath }
    jvmArgumentProviders.add(
        CommandLineArgumentProvider {
            listOf("-Djava.library.path=${jniDirProvider.get()}")
        },
    )
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)
    debugImplementation(libs.androidx.compose.ui.tooling)

    implementation(libs.androidx.sqlite.bundled)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)

    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    implementation(libs.zxing.core)
    implementation(libs.litertlm.android)
    implementation(libs.commons.compress)
    implementation(files("libs/sherpa-onnx-static-link-onnxruntime-2.0.3.aar"))

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testSqliteJniConfig("androidx.sqlite:sqlite-bundled-jvm:${libs.versions.sqlite.get()}")

    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.rules)
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.kotlinx.coroutines.test)
    androidTestImplementation(libs.okhttp.mockwebserver)
    androidTestImplementation(libs.okhttp.tls)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
}
