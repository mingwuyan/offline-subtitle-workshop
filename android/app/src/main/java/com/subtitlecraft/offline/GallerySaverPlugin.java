package com.subtitlecraft.offline;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Copies a generated subtitle file (SRT/TXT) from the app cache into Download/SubtitleWorkshop
 * through MediaStore, so it is visible to the file manager and subtitle players.
 * No storage permission is required on Android 10+ (minSdk 29).
 */
@CapacitorPlugin(name = "GallerySaver")
public class GallerySaverPlugin extends Plugin {

    static final String DOCUMENT_FOLDER = Environment.DIRECTORY_DOWNLOADS + "/SubtitleWorkshop";

    @PluginMethod
    public void saveDocument(PluginCall call) {
        String path = call.getString("path");
        String name = call.getString("name");
        String mime = call.getString("mime", "text/plain");
        if (path == null || name == null) { call.reject("path and name are required"); return; }
        File src = new File(path);
        try {
            String cache = getContext().getCacheDir().getCanonicalPath() + File.separator;
            if (!src.getCanonicalPath().startsWith(cache) || !src.isFile()) { call.reject("File not found in the app cache"); return; }
        } catch (IOException e) { call.reject(e.getMessage()); return; }

        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            cv.put(MediaStore.MediaColumns.RELATIVE_PATH, DOCUMENT_FOLDER);
            cv.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = null;
            try {
                uri = cr.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), cv);
                if (uri == null) throw new IOException("Downloads refused the new file");
                try (InputStream in = new FileInputStream(src); OutputStream out = cr.openOutputStream(uri)) {
                    if (out == null) throw new IOException("cannot open the output stream");
                    byte[] buf = new byte[1 << 16];
                    for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                }
                ContentValues done = new ContentValues();
                done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                cr.update(uri, done, null, null);
                JSObject ret = new JSObject();
                ret.put("uri", uri.toString());
                ret.put("folder", DOCUMENT_FOLDER);
                call.resolve(ret);
            } catch (Exception e) {
                if (uri != null) { try { cr.delete(uri, null, null); } catch (Exception ignored) { } }
                call.reject("Could not save the document: " + e.getMessage());
            }
        }).start();
    }
}
