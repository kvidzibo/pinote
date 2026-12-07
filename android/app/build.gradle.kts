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
        versionCode = 4
        versionName = "0.3.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    // The key of the published APKs, see docs/development.md. Only a build given it can update an installed release.
    val keystore = providers.environmentVariable("PINOTE_KEYSTORE").orNull
    if (keystore != null) signingConfigs.create("release") {
        storeFile = file(keystore)
        storePassword = providers.environmentVariable("PINOTE_KEYSTORE_PASSWORD").get()
        keyAlias = "pinote"
        keyPassword = storePassword
    }
    // The build installed on the phone: shrunk and optimized by R8, with the libraries' startup profiles. Without the
    // release key it is signed with the debug key, which is enough to test and measure it.
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
    lint {
        warningsAsErrors = true
        // targetSdk 35 and the pinned versions are decisions, see docs/development.md.
        disable += setOf("OldTargetApi", "GradleDependency")
    }
}

// Gradle removes the app after the emulator tests: on a phone in use that would delete its tasks. They run only where
// ANDROID_SERIAL names one emulator and `--serial` names nothing else; the tests themselves also refuse real hardware.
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
    testImplementation(libs.junit)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.ui.test)
    androidTestImplementation(libs.test.ext.junit)
    androidTestImplementation(libs.test.runner)
}
