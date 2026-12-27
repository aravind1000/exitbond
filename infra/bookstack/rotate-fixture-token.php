<?php
declare(strict_types=1);
if (getenv('EXITBOND_FIXTURE') !== '1' || getenv('DB_DATABASE') !== 'exitbond_bookstack_fixture') throw new RuntimeException('FIXTURE_ONLY');
$source = getenv('EXITBOND_BOOKSTACK_ROOT');
$credentialsPath = getenv('EXITBOND_FIXTURE_CREDENTIALS');
if (!$source || !$credentialsPath) throw new RuntimeException('FIXTURE_PATHS_REQUIRED');
chdir($source); require $source . '/vendor/autoload.php';
$app = require $source . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$credentials = json_decode(file_get_contents($credentialsPath), true, 512, JSON_THROW_ON_ERROR);
$old = explode(':', $credentials['tokens']['vendor'], 2);
$token = BookStack\Api\ApiToken::query()->where('token_id', $old[0])->where('name', 'ExitBond isolated fixture')->firstOrFail();
if (!Illuminate\Support\Facades\Hash::check($old[1], $token->secret)) throw new RuntimeException('FIXTURE_SECRET_MISMATCH');
$next = bin2hex(random_bytes(16));
$token->secret = Illuminate\Support\Facades\Hash::make($next); $token->save();
$credentials['tokens']['vendor'] = $token->token_id . ':' . $next;
file_put_contents($credentialsPath, json_encode($credentials, JSON_THROW_ON_ERROR), LOCK_EX);
echo "Isolated fixture vendor token rotated; old secret revoked.\n";
