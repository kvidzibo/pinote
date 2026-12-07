plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "io.github.kvidzibo.pinote"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.kvidzibo.pinote"
        minSdk = 35
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
    lint {
        warningsAsErrors = true
        // targetSdk 35 and the pinned versions are decisions, see docs/android-plan.md; the icon comes with the screens.
        disable += setOf("OldTargetApi", "GradleDependency", "MissingApplicationIcon")
    }
}

// FramesTest reads the frames it shares with the desktop tests: a change there runs the tests again.
tasks.withType<Test>().configureEach {
    inputs.file("../../electron/tests/phone-vectors.json")
}

dependencies {
    implementation(libs.serialization.json)
    testImplementation(libs.junit)
}
