plugins {
    alias(libs.plugins.android.application)
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "io.github.kvidzibo.pinote"
    // The libraries need this platform to compile against; what the app targets stays at 35.
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "io.github.kvidzibo.pinote"
        minSdk = 35
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
    // The computer's side of the link, for the unit tests and for the emulator tests.
    sourceSets {
        getByName("test").kotlin.directories += "src/sharedTest/kotlin"
        getByName("androidTest").kotlin.directories += "src/sharedTest/kotlin"
    }
    lint {
        warningsAsErrors = true
        // targetSdk 35 and the pinned versions are decisions, see docs/development.md.
        disable += setOf("OldTargetApi", "GradleDependency")
    }
}

// FramesTest reads the frames it shares with the desktop tests: a change there runs the tests again.
tasks.withType<Test>().configureEach {
    inputs.file("../../electron/tests/phone-vectors.json")
}

// The emulator tests replace the pairing key, and Gradle removes the app after them: on a phone in use that would
// delete its pairing and the notes waiting on it. They run only where ANDROID_SERIAL names one emulator and
// `--serial` names nothing else; the tests themselves also refuse real hardware.
val serial = providers.environmentVariable("ANDROID_SERIAL")
val asked = gradle.startParameter.taskRequests.flatMap { it.args }
tasks.matching { it.name == "connectedDebugAndroidTest" }.configureEach {
    doFirst {
        check(serial.orNull?.matches(Regex("emulator-[0-9]+")) == true && asked.none { it.startsWith("-serial") || it.startsWith("--serial") }) {
            "Set ANDROID_SERIAL to one emulator, for example emulator-5554, and pass no --serial"
        }
    }
}

dependencies {
    implementation(libs.serialization.json)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    implementation(libs.zxing.core)
    testImplementation(libs.junit)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.ui.test)
    androidTestImplementation(libs.test.ext.junit)
    androidTestImplementation(libs.test.runner)
}
