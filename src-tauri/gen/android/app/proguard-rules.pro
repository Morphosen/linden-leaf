# Preserve runtime annotations, generic signatures, and inner/enclosing class metadata
# required by Tauri's annotation-driven plugin dispatch, JNI, and Jackson serialization.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable

# Keep all Linden Leaf package classes, members, annotations, and native methods
-keep class com.lindenleaf.reader.** { *; }
-keepclassmembers class com.lindenleaf.reader.** { *; }

# Keep AndroidManifest-registered components (Activity, Service, BroadcastReceiver, ContentProvider)
-keep public class * extends android.app.Activity
-keep public class * extends android.app.Service
-keep public class * extends android.content.BroadcastReceiver
-keep public class * extends android.content.ContentProvider
-keep class com.lindenleaf.reader.MainActivity { *; }
-keep class com.lindenleaf.reader.LindenMediaPlaybackService { *; }

# Keep Tauri Android runtime, plugin manager, IPC/JNI bridges, and plugin annotations
-keep class app.tauri.** { *; }
-keepclassmembers class app.tauri.** { *; }
-keep @app.tauri.annotation.TauriPlugin class * {
    <init>(...);
    @app.tauri.annotation.Command <methods>;
    @app.tauri.annotation.PermissionCallback <methods>;
    @app.tauri.annotation.ActivityCallback <methods>;
    @app.tauri.annotation.Permission <methods>;
}
-keep @app.tauri.annotation.InvokeArg class * { *; }
-keepclassmembers class * {
    @app.tauri.JniMethod <methods>;
    @android.webkit.JavascriptInterface <methods>;
}
-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}

# Keep AndroidX WebKit reflection and Chromium support-lib boundary interfaces
-keep class androidx.webkit.** { *; }
-keep interface androidx.webkit.** { *; }
-keep class org.chromium.support_lib_boundary.** { *; }
-keep interface org.chromium.support_lib_boundary.** { *; }

# Keep Jackson annotations/serializers used by tauri-android PluginManager
-keep @com.fasterxml.jackson.databind.annotation.JsonDeserialize class * { *; }
-keep @com.fasterxml.jackson.databind.annotation.JsonSerialize class * { *; }
-keep class * extends com.fasterxml.jackson.databind.JsonDeserializer { *; }
-keep class * extends com.fasterxml.jackson.databind.JsonSerializer { *; }
-keepclassmembers class * {
    @com.fasterxml.jackson.annotation.* <fields>;
    @com.fasterxml.jackson.annotation.* <methods>;
}
-dontwarn com.fasterxml.jackson.databind.**
-dontwarn java.beans.**
