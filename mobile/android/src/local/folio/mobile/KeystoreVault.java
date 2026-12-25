package local.folio.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Android Keystore AES-256-GCM secret vault.
 * Independently encrypts webdav_password, siyuan_token, and ai_api_key;
 * plaintext secrets never cross back into the WebView.
 */
public final class KeystoreVault {
    public static final String SECRET_WEBDAV_PASSWORD = "webdav_password";
    public static final String SECRET_S3_SECRET_KEY = "s3_secret_key";
    public static final String SECRET_SIYUAN_TOKEN = "siyuan_token";
    public static final String SECRET_AI_API_KEY = "ai_api_key";

    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String PREFS_NAME = "folio_keystore_vault";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int GCM_TAG_BITS = 128;

    private static final Set<String> ALLOWED_SECRET_NAMES = Collections.unmodifiableSet(
        new HashSet<String>(Arrays.asList(
            SECRET_WEBDAV_PASSWORD,
            SECRET_S3_SECRET_KEY,
            SECRET_SIYUAN_TOKEN,
            SECRET_AI_API_KEY
        ))
    );

    private final SharedPreferences prefs;

    public KeystoreVault(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private void assertAllowedName(String name) {
        if (name == null || !ALLOWED_SECRET_NAMES.contains(name)) {
            throw new IllegalArgumentException("Unsupported secret name");
        }
    }

    private String aliasFor(String name) {
        return "folio_aes256_" + name;
    }

    private synchronized SecretKey getOrCreateKey(String name) throws Exception {
        String alias = aliasFor(name);
        KeyStore store = KeyStore.getInstance(ANDROID_KEYSTORE);
        store.load(null);
        if (!store.containsAlias(alias)) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
            KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
            )
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build();
            generator.init(spec);
            generator.generateKey();
        }
        return (SecretKey) store.getKey(alias, null);
    }

    public synchronized void saveSecret(String name, String plaintext) throws Exception {
        assertAllowedName(name);
        if (plaintext == null || plaintext.isEmpty()) {
            deleteSecret(name);
            return;
        }
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey(name));
        byte[] iv = cipher.getIV();
        byte[] encrypted = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        String encoded = Base64.encodeToString(iv, Base64.NO_WRAP)
            + ":"
            + Base64.encodeToString(encrypted, Base64.NO_WRAP);
        if (!prefs.edit().putString(name, encoded).commit()) {
            throw new IOException("无法写入加密凭据。");
        }
    }

    public synchronized String getSecret(String name) {
        assertAllowedName(name);
        String stored = prefs.getString(name, "");
        if (stored == null || stored.isEmpty()) {
            return "";
        }
        int sep = stored.indexOf(':');
        if (sep <= 0 || sep >= stored.length() - 1) {
            return "";
        }
        try {
            byte[] iv = Base64.decode(stored.substring(0, sep), Base64.NO_WRAP);
            byte[] ciphertext = Base64.decode(stored.substring(sep + 1), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(name), new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] plainBytes = cipher.doFinal(ciphertext);
            return new String(plainBytes, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    public synchronized boolean hasSecret(String name) {
        assertAllowedName(name);
        return !getSecret(name).isEmpty();
    }

    public synchronized void deleteSecret(String name) {
        assertAllowedName(name);
        prefs.edit().remove(name).commit();
    }
}
