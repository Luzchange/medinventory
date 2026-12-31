import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing is read from keystore.properties (never committed). Without it the release
// build falls back to the local debug key so the project still builds for anyone.
val signing = Properties().apply {
    val file = rootProject.file("keystore.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

android {
    namespace = "com.medinventory.scanner"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.medinventory.scanner"
        minSdk = 24
        targetSdk = 34
        versionCode = 7
        versionName = "1.9.0" // same as desktop/package.json
    }

    signingConfigs {
        if (signing.containsKey("storeFile")) create("release") {
            storeFile = rootProject.file(signing.getProperty("storeFile"))
            storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias")
            keyPassword = signing.getProperty("keyPassword")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    // Phones only: leaves out the emulator-only x86 libraries unless -PallAbis is passed
    if (!project.hasProperty("allAbis")) {
        defaultConfig.ndk.abiFilters += listOf("arm64-v8a", "armeabi-v7a")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    // ./gradlew testReleaseUnitTest -PscanServer=127.0.0.1:8765 also tests against a running MedInventory
    testOptions.unitTests.isIncludeAndroidResources = true
    testOptions.unitTests.all { it.systemProperty("scanServer", project.findProperty("scanServer") ?: "") }
    buildFeatures { viewBinding = true }
    packaging { jniLibs.useLegacyPackaging = false }
}

dependencies {
    val camerax = "1.4.2"
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.camera:camera-camera2:$camerax")
    implementation("androidx.camera:camera-lifecycle:$camerax")
    implementation("androidx.camera:camera-view:$camerax")
    implementation("com.google.mlkit:barcode-scanning:17.3.0") // bundled model: works offline
    implementation("com.google.mlkit:text-recognition:16.0.1") // bundled model: printed names on IDs
    implementation("com.google.zxing:core:3.5.3") // GS1 DataBar, which ML Kit does not read
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.14.1")
    testImplementation("org.json:json:20240303") // Android ships this; plain JVM tests need a copy
}
