package local.folio.mobile;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.TreeMap;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

/**
 * Pure-Java AWS Signature Version 4 (HMAC-SHA256) signer & ListObjectsV2 XML parser
 * for universal S3-compatible object storage (Qiniu Kodo, Cloudflare R2, Aliyun OSS, MinIO, AWS S3).
 * Zero Android runtime dependencies so this class is directly unit-tested on JVM.
 */
public final class S3Signer {
    public static final String EMPTY_PAYLOAD_SHA256 =
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    private S3Signer() {}

    public static final class SigV4Result {
        public final String authorization;
        public final String amzDate;
        public final String payloadSha256;
        public final String canonicalQuery;

        public SigV4Result(String authorization, String amzDate, String payloadSha256, String canonicalQuery) {
            this.authorization = authorization;
            this.amzDate = amzDate;
            this.payloadSha256 = payloadSha256;
            this.canonicalQuery = canonicalQuery;
        }
    }

    public static final class ListedObject {
        public final String name;
        public final String etag;
        public final long size;

        public ListedObject(String name, String etag, long size) {
            this.name = name;
            this.etag = etag;
            this.size = size;
        }
    }

    public static final class ListPage {
        public final List<ListedObject> objects;
        public final boolean isTruncated;
        public final String nextContinuationToken;

        public ListPage(List<ListedObject> objects, boolean isTruncated, String nextContinuationToken) {
            this.objects = Collections.unmodifiableList(objects);
            this.isTruncated = isTruncated;
            this.nextContinuationToken = nextContinuationToken;
        }
    }

    public static String sha256Hex(byte[] data) throws SecurityGuards.BridgeException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(data == null ? new byte[0] : data);
            return toHexLower(digest);
        } catch (Exception e) {
            throw new SecurityGuards.BridgeException("CRYPTO_ERROR", "SHA-256 计算失败。");
        }
    }

    public static byte[] hmacSha256(byte[] key, byte[] message) throws SecurityGuards.BridgeException {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(message);
        } catch (Exception e) {
            throw new SecurityGuards.BridgeException("CRYPTO_ERROR", "HMAC-SHA256 签名计算失败。");
        }
    }

    private static String toHexLower(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    /**
     * AWS SigV4 RFC 3986 percent-encoding (uppercase hex, space -> %20, optional slash encoding).
     */
    public static String awsUriEncode(String input, boolean encodeSlash) {
        if (input == null || input.isEmpty()) {
            return "";
        }
        byte[] bytes = input.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder(bytes.length * 3);
        for (byte raw : bytes) {
            int b = raw & 0xff;
            boolean unreserved =
                (b >= 'A' && b <= 'Z')
                || (b >= 'a' && b <= 'z')
                || (b >= '0' && b <= '9')
                || b == '-' || b == '.' || b == '_' || b == '~';
            if (unreserved || (!encodeSlash && b == '/')) {
                sb.append((char) b);
            } else {
                sb.append('%');
                sb.append(Character.toUpperCase(Character.forDigit((b >> 4) & 0xF, 16)));
                sb.append(Character.toUpperCase(Character.forDigit(b & 0xF, 16)));
            }
        }
        return sb.toString();
    }

    public static SigV4Result signV4(
        String method,
        String canonicalUri,
        List<String[]> queryParams,
        String hostHeader,
        Map<String, String> extraSignedHeaders,
        byte[] payload,
        String accessKeyId,
        String secretAccessKey,
        String region,
        long epochMillis
    ) throws SecurityGuards.BridgeException {
        SimpleDateFormat amzFmt = new SimpleDateFormat("yyyyMMdd'T'HHmmss'Z'", Locale.US);
        amzFmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        SimpleDateFormat dateFmt = new SimpleDateFormat("yyyyMMdd", Locale.US);
        dateFmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        Date now = new Date(epochMillis);
        String amzDate = amzFmt.format(now);
        String dateStamp = dateFmt.format(now);

        byte[] safePayload = payload == null ? new byte[0] : payload;
        String payloadSha256 = safePayload.length == 0 ? EMPTY_PAYLOAD_SHA256 : sha256Hex(safePayload);

        List<String[]> encodedQuery = new ArrayList<String[]>();
        if (queryParams != null) {
            for (String[] pair : queryParams) {
                if (pair != null && pair.length >= 2) {
                    encodedQuery.add(new String[] {
                        awsUriEncode(pair[0], true),
                        awsUriEncode(pair[1], true)
                    });
                }
            }
        }
        Collections.sort(encodedQuery, new Comparator<String[]>() {
            @Override
            public int compare(String[] a, String[] b) {
                int c = a[0].compareTo(b[0]);
                return c != 0 ? c : a[1].compareTo(b[1]);
            }
        });
        StringBuilder queryBuilder = new StringBuilder();
        for (int i = 0; i < encodedQuery.size(); i++) {
            if (i > 0) {
                queryBuilder.append('&');
            }
            queryBuilder.append(encodedQuery.get(i)[0]).append('=').append(encodedQuery.get(i)[1]);
        }
        String canonicalQuery = queryBuilder.toString();

        TreeMap<String, String> headers = new TreeMap<String, String>();
        headers.put("host", hostHeader.trim());
        headers.put("x-amz-content-sha256", payloadSha256);
        headers.put("x-amz-date", amzDate);
        if (extraSignedHeaders != null) {
            for (Map.Entry<String, String> entry : extraSignedHeaders.entrySet()) {
                if (entry.getKey() == null || entry.getValue() == null) {
                    continue;
                }
                String lowerKey = entry.getKey().trim().toLowerCase(Locale.ROOT);
                String cleanVal = entry.getValue().trim().replaceAll("\\s+", " ");
                if (!lowerKey.isEmpty() && !cleanVal.isEmpty()) {
                    headers.put(lowerKey, cleanVal);
                }
            }
        }

        StringBuilder canonicalHeaders = new StringBuilder();
        StringBuilder signedHeaders = new StringBuilder();
        boolean first = true;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            canonicalHeaders.append(entry.getKey()).append(':').append(entry.getValue()).append('\n');
            if (!first) {
                signedHeaders.append(';');
            }
            first = false;
            signedHeaders.append(entry.getKey());
        }

        String canonicalRequest =
            method.toUpperCase(Locale.ROOT) + "\n"
            + canonicalUri + "\n"
            + canonicalQuery + "\n"
            + canonicalHeaders.toString() + "\n"
            + signedHeaders.toString() + "\n"
            + payloadSha256;

        String credentialScope = dateStamp + "/" + region + "/s3/aws4_request";
        String stringToSign =
            "AWS4-HMAC-SHA256\n"
            + amzDate + "\n"
            + credentialScope + "\n"
            + sha256Hex(canonicalRequest.getBytes(StandardCharsets.UTF_8));

        byte[] kDate = hmacSha256(("AWS4" + secretAccessKey).getBytes(StandardCharsets.UTF_8), dateStamp.getBytes(StandardCharsets.UTF_8));
        byte[] kRegion = hmacSha256(kDate, region.getBytes(StandardCharsets.UTF_8));
        byte[] kService = hmacSha256(kRegion, "s3".getBytes(StandardCharsets.UTF_8));
        byte[] kSigning = hmacSha256(kService, "aws4_request".getBytes(StandardCharsets.UTF_8));
        String signature = toHexLower(hmacSha256(kSigning, stringToSign.getBytes(StandardCharsets.UTF_8)));

        String authorization =
            "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + credentialScope
            + ", SignedHeaders=" + signedHeaders.toString()
            + ", Signature=" + signature;

        return new SigV4Result(authorization, amzDate, payloadSha256, canonicalQuery);
    }

    public static ListPage parseListObjectsV2Xml(String xml, String stripPrefix)
            throws SecurityGuards.BridgeException {
        List<ListedObject> items = new ArrayList<ListedObject>();
        Set<String> seen = new HashSet<String>();
        boolean isTruncated = false;
        String nextToken = "";

        if (xml == null || xml.trim().isEmpty()) {
            return new ListPage(items, false, "");
        }

        try {
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(true);
            try {
                factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            } catch (Exception ignored) {
            }
            try {
                factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
                factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
            } catch (Exception ignored) {
            }
            factory.setExpandEntityReferences(false);

            DocumentBuilder builder = factory.newDocumentBuilder();
            Document doc = builder.parse(new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
            Element root = doc.getDocumentElement();
            if (root == null) {
                return new ListPage(items, false, "");
            }

            NodeList children = root.getChildNodes();
            for (int i = 0; i < children.getLength(); i++) {
                Node node = children.item(i);
                if (node.getNodeType() != Node.ELEMENT_NODE) {
                    continue;
                }
                String localName = node.getLocalName() != null ? node.getLocalName() : node.getNodeName();
                if ("IsTruncated".equalsIgnoreCase(localName)) {
                    isTruncated = "true".equalsIgnoreCase(textOf(node).trim());
                } else if ("NextContinuationToken".equalsIgnoreCase(localName)) {
                    nextToken = textOf(node).trim();
                } else if ("Contents".equalsIgnoreCase(localName)) {
                    String key = "";
                    String etag = "";
                    long size = -1L;
                    NodeList fields = node.getChildNodes();
                    for (int j = 0; j < fields.getLength(); j++) {
                        Node field = fields.item(j);
                        if (field.getNodeType() != Node.ELEMENT_NODE) {
                            continue;
                        }
                        String fname = field.getLocalName() != null ? field.getLocalName() : field.getNodeName();
                        if ("Key".equalsIgnoreCase(fname)) {
                            key = textOf(field).trim();
                        } else if ("ETag".equalsIgnoreCase(fname)) {
                            etag = SecurityGuards.normalizeEtag(textOf(field));
                        } else if ("Size".equalsIgnoreCase(fname)) {
                            try {
                                size = Long.parseLong(textOf(field).trim());
                            } catch (NumberFormatException ignored) {
                            }
                        }
                    }
                    if (key.startsWith(stripPrefix)) {
                        String rel = key.substring(stripPrefix.length());
                        if (!rel.isEmpty() && rel.indexOf('/') < 0 && seen.add(rel)) {
                            items.add(new ListedObject(rel, etag, size));
                        }
                    }
                }
            }
        } catch (Exception e) {
            throw new SecurityGuards.BridgeException("XML_PARSE_ERROR", "解析对象存储目录列表失败。");
        }

        return new ListPage(items, isTruncated, nextToken);
    }

    private static String textOf(Node node) {
        String content = node.getTextContent();
        return content == null ? "" : content;
    }

    public static String buildPropfindMultistatusXml(String virtualDirPath, List<ListedObject> entries) {
        String prefix = virtualDirPath.endsWith("/") ? virtualDirPath : (virtualDirPath + "/");
        StringBuilder sb = new StringBuilder();
        sb.append("<?xml version=\"1.0\" encoding=\"utf-8\"?><d:multistatus xmlns:d=\"DAV:\">");
        sb.append("<d:response><d:href>").append(encodeHrefPath(prefix)).append("</d:href></d:response>");
        if (entries != null) {
            for (ListedObject entry : entries) {
                sb.append("<d:response><d:href>")
                    .append(encodeHrefPath(prefix + entry.name))
                    .append("</d:href>");
                if (entry.etag != null && !entry.etag.isEmpty()) {
                    sb.append("<d:propstat><d:prop><d:getetag>")
                        .append(xmlEscape(entry.etag))
                        .append("</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>");
                }
                sb.append("</d:response>");
            }
        }
        sb.append("</d:multistatus>");
        return sb.toString();
    }

    private static String encodeHrefPath(String fullPath) {
        String[] parts = fullPath.split("/", -1);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) {
                sb.append('/');
            }
            sb.append(awsUriEncode(parts[i], true));
        }
        return sb.toString();
    }

    private static String xmlEscape(String s) {
        return s.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;");
    }
}
