plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.ancilla.companion"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.ancilla.companion"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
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
