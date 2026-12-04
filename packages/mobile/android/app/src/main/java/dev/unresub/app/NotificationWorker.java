package dev.unresub.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Every 30 minutes (when online) asks the UnReSub server for notifications newer than the last one
 * shown, and shows them. Stops when the session is gone or the server rejects it.
 */
public class NotificationWorker extends Worker {
    private static final String PREFS = "unresub.notifications";
    private static final String CHANNEL = "charges";
    private static final String PERIODIC = "unresub-notifications";
    private static final String NOW = "unresub-notifications-now";

    public NotificationWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean isEnabled(Context ctx) {
        return prefs(ctx).getBoolean("enabled", false);
    }

    /** A new server or account starts from its newest notification instead of replaying old ones. */
    static void setSession(Context ctx, String server, String token, String userId) {
        SharedPreferences p = prefs(ctx);
        SharedPreferences.Editor e = p.edit().putString("server", server).putString("token", token);
        String who = server + "|" + userId;
        if (userId != null && !who.equals(p.getString("who", null))) e.putString("who", who).putLong("lastId", -1L);
        e.apply();
        if (token == null) cancel(ctx);
        else if (isEnabled(ctx)) schedule(ctx);
    }

    static void enable(Context ctx, long afterId) {
        prefs(ctx).edit().putBoolean("enabled", true).putLong("lastId", afterId).apply();
        createChannel(ctx);
        schedule(ctx);
    }

    static void disable(Context ctx) {
        prefs(ctx).edit().putBoolean("enabled", false).apply();
        cancel(ctx);
    }

    private static void schedule(Context ctx) {
        Constraints online = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        WorkManager wm = WorkManager.getInstance(ctx);
        wm.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
            new PeriodicWorkRequest.Builder(NotificationWorker.class, 30, TimeUnit.MINUTES).setConstraints(online).build());
        wm.enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE,
            new OneTimeWorkRequest.Builder(NotificationWorker.class).setConstraints(online).build());
    }

    private static void cancel(Context ctx) {
        WorkManager wm = WorkManager.getInstance(ctx);
        wm.cancelUniqueWork(PERIODIC);
        wm.cancelUniqueWork(NOW);
    }

    private static void createChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Charges and subscriptions", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("Upcoming charges, low balance on the subscriptions card, new subscriptions and price changes.");
        ctx.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        SharedPreferences p = prefs(ctx);
        String server = p.getString("server", "");
        String token = p.getString("token", null);
        if (!p.getBoolean("enabled", false) || token == null || server == null || server.isEmpty()) return Result.success();
        long lastId = p.getLong("lastId", -1L);

        HttpURLConnection conn = null;
        try {
            URL url = new URL(server + "/api/notifications" + (lastId >= 0 ? "?after=" + lastId : ""));
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(20_000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status == 401 || status == 403) {
                // Signed out elsewhere or the session expired: wait for the app to sign in again.
                p.edit().remove("token").apply();
                return Result.success();
            }
            if (status != 200) return Result.retry();
            JSONObject body = new JSONObject(read(conn.getInputStream()));
            long latest = body.optLong("latestId", 0L);
            if (lastId < 0) {
                p.edit().putLong("lastId", latest).apply();
                return Result.success();
            }
            JSONArray items = body.optJSONArray("items");
            long seen = lastId;
            if (items != null) {
                createChannel(ctx);
                for (int i = 0; i < items.length(); i++) {
                    JSONObject n = items.getJSONObject(i);
                    long id = n.optLong("id", 0L);
                    show(ctx, (int) id, n.optString("title", "UnReSub"), n.optString("body", ""));
                    seen = Math.max(seen, id);
                }
            }
            p.edit().putLong("lastId", seen).apply();
            return Result.success();
        } catch (IOException e) {
            return Result.retry();
        } catch (Exception e) {
            return Result.failure();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @SuppressLint("MissingPermission")
    private static void show(Context ctx, int id, String title, String body) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        Intent open = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_unresub)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(tap)
            .setAutoCancel(true);
        NotificationManagerCompat.from(ctx).notify(id, b.build());
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream s = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            for (int n; (n = s.read(buf)) > 0; ) out.write(buf, 0, n);
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }
}
