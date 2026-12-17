<?php
// Ponte do Zayed Voz: repassa /pasta/index.php?p=/api/... para o servidor Node (porta 3100 da mesma máquina).
// Use só se o site não puder repassar a pasta direto para o Node pelo Nginx (veja INSTALAR.md, jeito B).
// Copie este arquivo para a pasta da ponte do site (ex.: /zayed-voz-api/index.php).

$NODE = getenv('ZAYED_VOZ_NODE') ?: 'http://127.0.0.1:3100';

$p = isset($_GET['p']) ? (string) $_GET['p'] : '';
if (strpos($p, '/api/') !== 0) {
  http_response_code(404);
  header('Content-Type: application/json');
  echo '{"error":"Rota não encontrada."}';
  exit;
}

$headers = [];
foreach (['HTTP_AUTHORIZATION' => 'Authorization', 'CONTENT_TYPE' => 'Content-Type', 'HTTP_X_FORWARDED_FOR' => 'X-Forwarded-For'] as $k => $name) {
  if (!empty($_SERVER[$k])) $headers[] = "$name: " . $_SERVER[$k];
}
if (empty($_SERVER['HTTP_AUTHORIZATION']) && function_exists('getallheaders')) {
  foreach (getallheaders() as $k => $v) if (strtolower($k) === 'authorization') $headers[] = "Authorization: $v";
}
$headers[] = 'X-Real-IP: ' . ($_SERVER['REMOTE_ADDR'] ?? '');
$headers[] = 'Expect:';

$ch = curl_init($NODE . $p);
curl_setopt_array($ch, [
  CURLOPT_CUSTOMREQUEST => $_SERVER['REQUEST_METHOD'],
  CURLOPT_HTTPHEADER => $headers,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HEADER => true,
  CURLOPT_TIMEOUT => 720, // gerações longas podem levar minutos
]);
if (!in_array($_SERVER['REQUEST_METHOD'], ['GET', 'HEAD'], true)) {
  curl_setopt($ch, CURLOPT_POSTFIELDS, file_get_contents('php://input'));
}
$res = curl_exec($ch);
if ($res === false) {
  http_response_code(502);
  header('Content-Type: application/json');
  echo '{"error":"O servidor do Zayed Voz não respondeu. Tente de novo em instantes."}';
  exit;
}
$size = curl_getinfo($ch, CURLINFO_HEADER_SIZE);
http_response_code(curl_getinfo($ch, CURLINFO_HTTP_CODE));
foreach (explode("\r\n", substr($res, 0, $size)) as $line) {
  if (preg_match('/^(Content-Type|Content-Disposition|Cache-Control|X-Tokens|X-Semelhanca):/i', $line)) header($line);
}
curl_close($ch);
echo substr($res, $size);
