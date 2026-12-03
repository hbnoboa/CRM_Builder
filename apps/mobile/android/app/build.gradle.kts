plugins {
    id("com.android.application")
    id("kotlin-android")
    id("dev.flutter.flutter-gradle-plugin")
    id("com.google.gms.google-services") apply false
}

// APK de testes (servidor dev) com pacote proprio (".dev"): fica instalado junto com o de
// prod. O google-services.json so tem o pacote de prod, entao o Firebase (push) entra so
// no de prod; no de dev a inicializacao falha e o app segue sem push (ja tratado no app).
val appIdSuffix = System.getenv("APP_ID_SUFFIX") ?: ""
if (appIdSuffix.isEmpty()) {
    apply(plugin = "com.google.gms.google-services")
}

android {
    namespace = "com.crmbuilder.mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_11.toString()
    }

    defaultConfig {
        applicationId = "com.crmbuilder.mobile"
        // PowerSync requires minSdk 24+
        minSdk = 24
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
        multiDexEnabled = true
        // Nome no celular: o APK de testes (servidor dev) aparece como "CRM Builder DEV"
        manifestPlaceholders["appLabel"] = System.getenv("APP_LABEL") ?: "CRM Builder"
        if (appIdSuffix.isNotEmpty()) applicationIdSuffix = appIdSuffix
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("debug")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
}

flutter {
    source = "../.."
}
