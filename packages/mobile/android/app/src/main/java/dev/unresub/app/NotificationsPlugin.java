package dev.unresub.app;

import android.Manifest;
import android.content.Context;
import android.os.Build;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Notifications in the app without Google's push service: NotificationWorker polls the person's
 * own UnReSub server for new notifications and shows them. The web app keeps the session here in step.
 */
@CapacitorPlugin(
    name = "UnresubNotifications",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class NotificationsPlugin extends Plugin {

    private Context ctx() {
        return getContext().getApplicationContext();
    }

    /** "granted", "denied" or "prompt" (Android 13+ hasn't asked yet). */
    private String permission() {
        if (NotificationManagerCompat.from(ctx()).areNotificationsEnabled()) return "granted";
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.DENIED) return "prompt";
        return "denied";
    }

    @PluginMethod
    public void setSession(PluginCall call) {
        NotificationWorker.setSession(ctx(), call.getString("server", ""), call.getString("token"), call.getString("userId"));
        call.resolve();
    }

    @PluginMethod
    public void enable(PluginCall call) {
        NotificationWorker.enable(ctx(), call.getData().optLong("afterId", -1L));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "permissionResult");
            return;
        }
        resolveStatus(call);
    }

    @PermissionCallback
    private void permissionResult(PluginCall call) {
        resolveStatus(call);
    }

    @PluginMethod
    public void disable(PluginCall call) {
        NotificationWorker.disable(ctx());
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        resolveStatus(call);
    }

    private void resolveStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("enabled", NotificationWorker.isEnabled(ctx()));
        ret.put("permission", permission());
        call.resolve(ret);
    }
}
