plugins {
    alias(libs.plugins.android.test)
    alias(libs.plugins.baselineprofile)
}

// Generates the app's startup profiles; run by scripts/baseline-profile.sh. Only on an emulator Gradle starts and
// removes itself: the generation installs and removes the app, which on a phone would delete its tasks.
android {
    namespace = "io.github.kvidzibo.pinote.baselineprofile"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }
    defaultConfig {
        minSdk = 35
        targetSdk = 35
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
    targetProjectPath = ":app"
    testOptions.managedDevices.localDevices {
        create("pixel8Api35") {
            device = "Pixel 8"
            apiLevel = 35
            systemImageSource = "google"
            testedAbi = "x86_64"
        }
    }
}

baselineProfile {
    managedDevices += "pixel8Api35"
    useConnectedDevices = false
}

// Nothing here runs on a connected device, whatever is asked.
check(!providers.gradleProperty("androidx.baselineprofile.forceonlyconnecteddevices").isPresent) {
    "The startup profiles are generated only on the managed emulator: remove androidx.baselineprofile.forceonlyconnecteddevices"
}
tasks.matching { it.name.startsWith("connected") }.configureEach {
    doFirst { error("The startup profiles are generated only on the managed emulator, not on a connected device") }
}

dependencies {
    implementation(libs.test.ext.junit)
    implementation(libs.benchmark.macro)
    implementation(libs.uiautomator)
}
