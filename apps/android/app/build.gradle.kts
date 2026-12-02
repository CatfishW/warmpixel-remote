plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.warmpixel.remote"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.warmpixel.remote"
        minSdk = 24
        targetSdk = 35
        // From the repo VERSION file via scripts/build-android.sh (0.2.0 → 200).
        versionCode = (System.getenv("WPR_VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("WPR_VERSION_NAME") ?: "0.1.0"
    }
    signingConfigs {
        create("release") {
            val ks = System.getenv("WPR_KEYSTORE")
            if (ks != null) {
                storeFile = file(ks)
                storePassword = System.getenv("WPR_KEYSTORE_PASS")
                keyAlias = System.getenv("WPR_KEY_ALIAS") ?: "warmpixel"
                keyPassword = System.getenv("WPR_KEY_PASS") ?: System.getenv("WPR_KEYSTORE_PASS")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (System.getenv("WPR_KEYSTORE") != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    androidResources { noCompress += listOf("woff2") }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.core:core-ktx:1.15.0")
}
