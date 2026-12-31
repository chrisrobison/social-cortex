<?php
/**
 * Minimal OpenAI-Compatible LLM Proxy Endpoint.
 *
 * Protects cloud LLM API credentials on the server while forwarding
 * chat completion requests to OpenAI or any configured OpenAI-compatible
 * endpoint (such as LM Studio, OpenRouter, or self-hosted vLLM).
 */

header('Content-Type: application/json');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed. Use POST.']);
    exit;
}

$configPath = __DIR__ . '/config.php';
$config = file_exists($configPath) ? require $configPath : [
    'LLM_API_KEY'       => getenv('OPENAI_API_KEY') ?: getenv('LLM_API_KEY') ?: '',
    'LLM_ENDPOINT'      => getenv('LLM_ENDPOINT') ?: 'https://api.openai.com/v1/chat/completions',
    'LLM_DEFAULT_MODEL' => getenv('LLM_DEFAULT_MODEL') ?: 'gpt-4o-mini',
];

$rawBody = file_get_contents('php://input');
$payload = json_decode($rawBody, true);
if (!is_array($payload) || empty($payload['messages'])) {
    http_response_code(400);
    echo json_encode(['error' => 'Request must include a valid "messages" array.']);
    exit;
}

$endpoint = $config['LLM_ENDPOINT'] ?? 'https://api.openai.com/v1/chat/completions';
$apiKey = $config['LLM_API_KEY'] ?? '';

// Require key unless pointing to localhost (e.g. LM Studio)
$isLocal = preg_match('#^https?://(localhost|127\.0\.0\.1)(:\d+)?/#', $endpoint);
if (!$isLocal && !$apiKey) {
    http_response_code(503);
    echo json_encode(['error' => 'LLM_API_KEY is not configured on the server.']);
    exit;
}

$forward = [
    'model'       => $payload['model'] ?? ($config['LLM_DEFAULT_MODEL'] ?? 'gpt-4o-mini'),
    'messages'    => $payload['messages'],
    'temperature' => isset($payload['temperature']) ? (float)$payload['temperature'] : 0.7,
    'max_tokens'  => isset($payload['max_tokens']) ? min(600, max(16, (int)$payload['max_tokens'])) : 180,
];

$headers = ['Content-Type: application/json'];
if ($apiKey) {
    $headers[] = 'Authorization: Bearer ' . $apiKey;
}

$ch = curl_init($endpoint);
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 25,
    CURLOPT_HTTPHEADER => $headers,
    CURLOPT_POSTFIELDS => json_encode($forward),
]);

$response = curl_exec($ch);
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
$err = curl_error($ch);
curl_close($ch);

if ($response === false) {
    http_response_code(502);
    echo json_encode(['error' => 'LLM upstream request failed: ' . $err]);
    exit;
}

http_response_code($httpCode ?: 200);
echo $response;
