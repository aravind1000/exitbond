<?php
// LOCAL FIXTURE ONLY. Reviewed upstream model API; execution against v26.05.5 remains a release gate.
declare(strict_types=1);
if (getenv('EXITBOND_FIXTURE') !== '1' || getenv('DB_DATABASE') !== 'exitbond_bookstack_fixture') {
    throw new RuntimeException('FIXTURE_DATABASE_REQUIRED');
}
$source = getenv('EXITBOND_BOOKSTACK_ROOT') ?: '/app/www';
chdir($source);
require $source . '/vendor/autoload.php';
$app = require $source . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$target = getenv('EXITBOND_FIXTURE_CREDENTIALS') ?: '/opt/exitbond/generated/credentials.json';
if (file_exists($target)) throw new RuntimeException('FIXTURE_ALREADY_BOOTSTRAPPED');
if (Illuminate\Support\Facades\DB::table('entities')->count() !== 0) throw new RuntimeException('EMPTY_FIXTURE_DATABASE_REQUIRED');
if (!is_dir(dirname($target)) && !mkdir(dirname($target), 0700, true)) throw new RuntimeException('CREDENTIAL_DIRECTORY_FAILED');
$credentials = [];
Illuminate\Support\Facades\DB::transaction(function () use (&$credentials) {
    $adminRole = BookStack\Users\Models\Role::query()->where('system_name', 'admin')->firstOrFail();
    $admin = BookStack\Users\Models\User::query()->where('email', 'admin@admin.com')->firstOrFail();
    $admin->password = Illuminate\Support\Facades\Hash::make(bin2hex(random_bytes(32)));
    $admin->save();
    $users = ['vendor' => $admin];
    $apiPermission = BookStack\Permissions\Models\RolePermission::query()->where('name', 'access-api')->firstOrFail();
    foreach (['customer', 'restricted', 'outsider'] as $principal) {
        $role = new BookStack\Users\Models\Role();
        $role->display_name = 'ExitBond fixture ' . $principal;
        $role->description = 'LOCAL TEST DATA. Explicit content grants only.';
        $role->save();
        $role->permissions()->attach($apiPermission->id);
        $user = new BookStack\Users\Models\User();
        $user->name = 'Fixture ' . $principal;
        $user->email = $principal . '@fixture.invalid';
        $user->slug = 'fixture-' . $principal;
        $user->password = Illuminate\Support\Facades\Hash::make(bin2hex(random_bytes(32)));
        $user->email_confirmed = true;
        $user->save();
        $user->roles()->attach($role->id);
        $users[$principal] = $user;
        $credentials['roles'][$principal] = $role->id;
    }
    foreach ($users as $principal => $user) {
        $token = new BookStack\Api\ApiToken();
        $secret = bin2hex(random_bytes(16));
        $token->token_id = bin2hex(random_bytes(16));
        $token->secret = Illuminate\Support\Facades\Hash::make($secret);
        $token->name = 'ExitBond isolated fixture';
        $token->expires_at = date('Y-m-d', time() + 7 * 86400);
        $token->user_id = $user->id;
        $token->save();
        $credentials['tokens'][$principal] = $token->token_id . ':' . $secret;
    }
});
$handle = fopen($target, 'x');
if (!$handle) throw new RuntimeException('CREDENTIAL_WRITE_FAILED');
chmod($target, 0600);
fwrite($handle, json_encode($credentials, JSON_THROW_ON_ERROR));
fclose($handle);
echo "Fixture users and token file created; secrets are not printed.\n";
