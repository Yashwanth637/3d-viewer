package com.gmc.viewer;

import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import com.getcapacitor.BridgeActivity;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;

public class MainActivity extends BridgeActivity {
    private static final String TAG = "GMC3DViewer";
    private String pendingFilePath = null;
    private String pendingFileName = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        try {
            View rootView = findViewById(android.R.id.content);
            if (rootView != null) {
                rootView.setBackgroundColor(Color.parseColor("#2a2b2e"));
                ViewCompat.setOnApplyWindowInsetsListener(rootView, (v, windowInsets) -> {
                    Insets insets = windowInsets.getInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                    );
                    v.setPadding(insets.left, insets.top, insets.right, insets.bottom);
                    return WindowInsetsCompat.CONSUMED;
                });
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to apply window insets listener", e);
        }

        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                webView.addJavascriptInterface(new AndroidFileInterface(), "AndroidFileBridge");
            }
        } catch (Exception e) {
            Log.e(TAG, "Failed to attach AndroidFileBridge", e);
        }

        handleIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(action) || Intent.ACTION_EDIT.equals(action)) {
            uri = intent.getData();
        } else if (Intent.ACTION_SEND.equals(action)) {
            uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        }

        if (uri == null) return;
        Log.i(TAG, "Received file intent with URI: " + uri);

        copyUriAndNotifyWeb(uri);
    }

    private void copyUriAndNotifyWeb(Uri uri) {
        new Thread(() -> {
            try {
                String displayName = queryDisplayName(uri);
                if (displayName == null || displayName.trim().isEmpty()) {
                    displayName = "imported_model.step";
                }

                // Strip any path/provider prefixes (e.g. primary:Download/foo.step) and sanitize cache filename
                int slashIdx = displayName.lastIndexOf('/');
                if (slashIdx >= 0 && slashIdx + 1 < displayName.length()) {
                    displayName = displayName.substring(slashIdx + 1);
                }
                int colonIdx = displayName.lastIndexOf(':');
                if (colonIdx >= 0 && colonIdx + 1 < displayName.length()) {
                    displayName = displayName.substring(colonIdx + 1);
                }
                String safeDiskName = System.currentTimeMillis() + "_" + displayName.replaceAll("[^a-zA-Z0-9._-]", "_");

                File cacheDir = new File(getCacheDir(), "opened_models");
                if (!cacheDir.exists()) {
                    cacheDir.mkdirs();
                }

                // Remove old cached files (> 10 min) so cache doesn't grow unbounded
                File[] existing = cacheDir.listFiles();
                if (existing != null) {
                    long cutoff = System.currentTimeMillis() - 600_000L;
                    for (File f : existing) {
                        if (f.isFile() && f.lastModified() < cutoff) {
                            f.delete();
                        }
                    }
                }

                File destFile = new File(cacheDir, safeDiskName);
                long totalBytes = 0;
                try (InputStream in = getContentResolver().openInputStream(uri)) {
                    if (in == null) {
                        Log.e(TAG, "ContentResolver returned null InputStream for URI: " + uri);
                        return;
                    }
                    try (OutputStream out = new FileOutputStream(destFile)) {
                        byte[] buffer = new byte[65536];
                        int len;
                        while ((len = in.read(buffer)) != -1) {
                            out.write(buffer, 0, len);
                            totalBytes += len;
                        }
                        out.flush();
                    }
                }

                if (totalBytes <= 0 || !destFile.exists()) {
                    Log.e(TAG, "Copied 0 bytes from URI: " + uri);
                    return;
                }

                final String absPath = destFile.getAbsolutePath();
                final String finalName = displayName;
                Log.i(TAG, "Copied intent file (" + totalBytes + " bytes) to: " + absPath + " (" + finalName + ")");

                runOnUiThread(() -> {
                    pendingFilePath = absPath;
                    pendingFileName = finalName;
                    sendToWebView(absPath, finalName);
                });
            } catch (Exception e) {
                Log.e(TAG, "Error handling file from intent", e);
            }
        }).start();
    }

    private String queryDisplayName(Uri uri) {
        String displayName = null;
        if ("content".equalsIgnoreCase(uri.getScheme())) {
            try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int colIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (colIdx >= 0) {
                        displayName = cursor.getString(colIdx);
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Could not query display name from content resolver", e);
            }
        }
        if (displayName == null || displayName.trim().isEmpty()) {
            displayName = uri.getLastPathSegment();
        }
        return displayName;
    }

    private void sendToWebView(String filePath, String fileName) {
        WebView webView = getBridge().getWebView();
        if (webView != null) {
            String safePath = filePath.replace("\\", "\\\\").replace("'", "\\'");
            String safeName = fileName.replace("\\", "\\\\").replace("'", "\\'");
            String js = "if (window.handleAndroidOpenFile) { window.handleAndroidOpenFile('" + safePath + "', '" + safeName + "'); }";
            webView.evaluateJavascript(js, null);
        }
    }

    public class AndroidFileInterface {
        @JavascriptInterface
        public String getPendingFilePath() {
            return pendingFilePath;
        }

        @JavascriptInterface
        public String getPendingFileName() {
            return pendingFileName;
        }

        @JavascriptInterface
        public void clearPendingFile() {
            pendingFilePath = null;
            pendingFileName = null;
        }

        private File resolveSafeCacheFile(String path) throws Exception {
            if (path == null) return null;
            File cacheRoot = new File(getCacheDir(), "opened_models").getCanonicalFile();
            File target = new File(path).getCanonicalFile();
            String rootPath = cacheRoot.getPath() + File.separator;
            if (!target.getPath().startsWith(rootPath) || !target.isFile()) {
                return null;
            }
            return target;
        }

        @JavascriptInterface
        public long getFileSize(String path) {
            try {
                File f = resolveSafeCacheFile(path);
                return f != null ? f.length() : -1L;
            } catch (Exception e) {
                Log.w(TAG, "getFileSize failed", e);
                return -1L;
            }
        }

        @JavascriptInterface
        public String readFileBase64Chunk(String path, long offset, int length) {
            try {
                File f = resolveSafeCacheFile(path);
                if (f == null || offset < 0 || length <= 0) return "";
                long fileLen = f.length();
                if (offset >= fileLen) return "";
                int toRead = (int) Math.min(length, fileLen - offset);
                byte[] buf = new byte[toRead];
                try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
                    raf.seek(offset);
                    raf.readFully(buf);
                }
                return Base64.encodeToString(buf, Base64.NO_WRAP);
            } catch (Exception e) {
                Log.e(TAG, "readFileBase64Chunk failed", e);
                return "";
            }
        }

        @JavascriptInterface
        public void notifyWebReady() {
            if (pendingFilePath != null && pendingFileName != null) {
                final String p = pendingFilePath;
                final String n = pendingFileName;
                runOnUiThread(() -> sendToWebView(p, n));
            }
        }
    }
}
