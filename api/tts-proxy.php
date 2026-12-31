<?php
/**
 * Optional Deepgram Aura Text-to-Speech Proxy Endpoint.
 * Protects DEEPGRAM_API_KEY server-side and streams audio/mpeg back to browser.
 */

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Method not allowed. Use POST.']);
    exit;
}

$configPath = __DIR__ . '/config.php';
$config = file_exists($configPath) ? require $configPath : [
    'DEEPGRAM_API_KEY'   => getenv('DEEPGRAM_API_KEY') ?: '',
    'DEEPGRAM_TTS_MODEL' => getenv('DEEPGRAM_TTS_MODEL') ?: 'aura-asteria-en',
];

$apiKey = $config['DEEPGRAM_API_KEY'] ?? '';
if (!$apiKey) {
    http_response_code(503);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'DEEPGRAM_API_KEY is not configured.']);
    exit;
}

$payload = json_decode(file_get_contents('php://input'), true);
$text = trim((string)($payload['text'] ?? ''));
if ($text === '') {
    http_response_code(400);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Missing non-empty "text" field.']);
    exit;
}

$model = urlencode($payload['model'] ?? ($config['DEEPGRAM_TTS_MODEL'] ?? 'aura-asteria-en'));
$url = "https://api.deepgram.com/v1/speak?model={$model}";

$ch = curl_init($url);
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 20,
    CURLOPT_HTTPHEADER => [
        'Authorization: Token ' . $apiKey,
        'Content-Type: application/json',
    ],
    CURLOPT_POSTFIELDS => json_encode(['text' => $text]),
]);

$audio = curl_exec($ch);
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
$contentType = curl_getinfo($ch, CURLINFO_CONTENT_TYPE) ?: 'audio/mpeg';
curl_close($ch);

http_response_code($httpCode ?: 200);
header('Content-Type: ' . $contentType);
echo $audio;
