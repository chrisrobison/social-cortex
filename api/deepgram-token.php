<?php
/**
 * Deepgram Ephemeral JWT Token Endpoint.
 *
 * Keeps DEEPGRAM_API_KEY strictly on the server and requests a short-lived
 * access token from POST https://api.deepgram.com/v1/auth/grant for browser
 * WebSocket authentication via subprotocol ['token', access_token].
 */

header('Content-Type: application/json');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed. Use POST.']);
    exit;
}

$configPath = __DIR__ . '/config.php';
$config = file_exists($configPath) ? require $configPath : [
    'DEEPGRAM_API_KEY' => getenv('DEEPGRAM_API_KEY') ?: '',
];

$apiKey = $config['DEEPGRAM_API_KEY'] ?? '';
if (!$apiKey) {
    http_response_code(503);
    echo json_encode(['error' => 'DEEPGRAM_API_KEY is not configured on the server.']);
    exit;
}

$ch = curl_init('https://api.deepgram.com/v1/auth/grant');
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 10,
    CURLOPT_HTTPHEADER => [
        'Authorization: Token ' . $apiKey,
        'Content-Type: application/json',
    ],
    CURLOPT_POSTFIELDS => json_encode(['ttl_seconds' => 60]),
]);

$response = curl_exec($ch);
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
$err = curl_error($ch);
curl_close($ch);

if ($response === false) {
    http_response_code(502);
    echo json_encode(['error' => 'Failed to reach Deepgram auth API: ' . $err]);
    exit;
}

http_response_code($httpCode ?: 200);
echo $response;
