// Panduan pengguna SB Git — Bahasa Indonesia.
// Semua langkah di sini merujuk ke tombol/menu yang benar-benar ada di
// aplikasi dan ke perilaku backend yang sebenarnya; batasan yang jujur
// (mis. transport SSH belum aktif) ditulis apa adanya.
import { Card, PageTitle } from '../components/ui';

const SECTIONS: Array<{ id: string; title: string }> = [
  { id: 'akun', title: '1. Akun: daftar, masuk & profil' },
  { id: 'pat', title: '2. Personal Access Token (PAT)' },
  { id: 'ssh-gpg', title: '3. Kunci SSH & GPG' },
  { id: '2fa', title: '4. Two-factor authentication (2FA)' },
  { id: 'repo', title: '5. Repository: buat, clone & push pertama' },
  { id: 'tambah-file', title: '6. Tambah file: buat & upload lewat web' },
  { id: 'branch', title: '7. Branch, compare & tag' },
  { id: 'issues', title: '8. Issues' },
  { id: 'pr', title: '9. Pull requests' },
  { id: 'actions', title: '10. Actions (otomatisasi)' },
  { id: 'projects', title: '11. Projects, Discussions, Wiki & Gists' },
  { id: 'releases', title: '12. Releases' },
  { id: 'star', title: '13. Star, Watch, Fork & Pin' },
  { id: 'search', title: '14. Search & Notifications' },
  { id: 'org', title: '15. Organisasi & tim' },
  { id: 'pengaturan-repo', title: '16. Pengaturan repository' },
  { id: 'insights', title: '17. Insights & Security' },
  { id: 'api', title: '18. REST API' },
];

function scrollTo(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function H({ id, children }: { id: string; children: React.ReactNode }) {
  return <h2 id={id} className="mb-2 scroll-mt-4 border-b border-[#30363d] pb-2 text-base font-semibold">{children}</h2>;
}

function Steps({ children }: { children: React.ReactNode }) {
  return <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-relaxed">{children}</ol>;
}

function Code({ children }: { children: React.ReactNode }) {
  return <pre className="mt-2 overflow-x-auto rounded border border-[#30363d] bg-[#0d1117] p-3 text-xs leading-relaxed">{children}</pre>;
}

export default function GuideSection() {
  return (
    <div>
      <PageTitle title="Panduan SB Git" subtitle="Cara memakai semua fitur, langkah demi langkah" />
      <Card className="mb-4 p-5">
        <p className="text-sm text-[#7d8590]">
          SB Git adalah layanan hosting git seperti GitHub: akun, repository, issue, pull request, sampai
          otomatisasi — semuanya jalan di server ini sendiri. Panduan ini ditulis dalam Bahasa Indonesia.
          Kalau ada tombol yang tidak kamu temukan, pastikan kamu sudah masuk (sign in) dan punya akses
          tulis ke repository itu; kalau belum, server akan menolak dengan pesan “Write access required”.
        </p>
        <h3 className="mb-2 mt-4 text-sm font-semibold">Daftar isi</h3>
        <ul className="grid gap-1 sm:grid-cols-2">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <button type="button" onClick={() => scrollTo(s.id)} className="text-left text-sm text-[#58a6ff] hover:underline">
                {s.title}
              </button>
            </li>
          ))}
        </ul>
      </Card>

      <div className="space-y-4">
        <Card className="p-5">
          <H id="akun">1. Akun: daftar, masuk &amp; profil</H>
          <Steps>
            <li>Buka <a href="#/signup">Sign up</a>, isi username, email, dan kata sandi (minimal 8 karakter), lalu masuk lewat <a href="#/login">Login</a>.</li>
            <li>Profilmu ada di <a href="#/settings/profile">Settings → Profile</a>: nama, bio, perusahaan, lokasi, dan website. Perubahan disimpan dengan tombol “Update profile”.</li>
            <li>Ganti kata sandi di <a href="#/settings/password">Settings → Password</a>: isi kata sandi lama dan kata sandi baru, lalu “Change password”.</li>
            <li>Alamat email tambahan bisa ditambah di <a href="#/settings/emails">Settings → Emails</a>. Catatan jujur: server ini tidak memakai SMTP sungguhan, jadi email tidak benar-benar terverifikasi lewat tautan — statusnya tetap “Unverified”.</li>
            <li>Perangkat yang sedang masuk bisa dilihat di <a href="#/settings/sessions">Settings → Sessions</a>.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="pat">2. Personal Access Token (PAT)</H>
          <Steps>
            <li>Buka <a href="#/settings/tokens">Settings → Personal access tokens</a>, isi nama token, lalu isi scope (dipisah koma): <code>repo</code> untuk akses repository &amp; git push, <code>issues</code> untuk issue, <code>admin:org</code> untuk mengelola organisasi, <code>delete_repo</code> untuk menghapus repository. Boleh juga isi tanggal kedaluwarsa — kalau kosong, token tidak kedaluwarsa.</li>
            <li>Klik “Create token”. Token hanya ditampilkan <strong>satu kali</strong> — salin dan simpan di tempat aman. Daftar token tidak pernah menampilkan lagi nilai tokennya.</li>
            <li>Untuk <code>git push</code> lewat HTTPS, pakai HTTP Basic auth: username diisi username SB Git kamu, password diisi token PAT (bukan kata sandi akun).</li>
            <li>Token yang tidak dipakai lagi bisa dihapus (revoke) dari daftar yang sama. Token yang dihapus langsung tidak bisa dipakai lagi.</li>
          </Steps>
          <Code>{`git push origin main
Username: nama-kamu
Password: <token PAT kamu>`}</Code>
        </Card>

        <Card className="p-5">
          <H id="ssh-gpg">3. Kunci SSH &amp; GPG</H>
          <Steps>
            <li>Kunci SSH diisi di <a href="#/settings/ssh">Settings → SSH keys</a>: beri judul, tempel isi kunci publikmu (baris <code>ssh-ed25519 ...</code> atau <code>ssh-rsa ...</code>). SB Git menampilkan sidik jari (fingerprint) SHA256 tiap kunci, dan kunci bisa dihapus dari daftar yang sama.</li>
            <li><strong>Transport git lewat SSH sudah aktif:</strong> clone &amp; push lewat <code>ssh://git@&lt;host&gt;:2222/owner/repo.git</code> memakai kunci SSH yang kamu simpan di atas (atau deploy key repo). Port default 2222 — bila deployment mendengarkan di 22, pakai port itu. HTTPS + PAT tetap bisa dipakai sebagai alternatif.</li>
            <li>Kunci GPG diisi di <a href="#/settings/gpg">Settings → GPG keys</a>: tempel kunci publik PGP (format ASCII-armored). SB Git menampilkan sidik jarinya. Kunci ini dipakai untuk tanda tangan commit.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="2fa">4. Two-factor authentication (2FA)</H>
          <Steps>
            <li>Buka <a href="#/settings/twofa">Settings → Two-factor auth</a>, lalu klik “Enroll TOTP”.</li>
            <li>Pindai kode QR yang muncul (atau salin secret-nya) ke aplikasi authenticator di HP, misalnya Google Authenticator atau Authy.</li>
            <li>Masukkan kode 6 digit dari aplikasi itu, lalu verifikasi. Simpan baik-baik backup codes yang ditampilkan — itu jalan masuk darurat kalau HP-mu hilang.</li>
            <li>Setelah aktif, setiap login akan meminta kode dari aplikasi authenticator. 2FA bisa dimatikan lagi dari halaman yang sama (“Disable”).</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="repo">5. Repository: buat, clone &amp; push pertama</H>
          <Steps>
            <li>Buat repo dari tombol “+” di atas lalu “New repository”, atau langsung ke <a href="#/new">New repository</a>. Isi nama, deskripsi, dan pilih Public atau Private.</li>
            <li>Nama repo bebas: boleh huruf besar, angka semua (mis. “123”), spasi (mis. “Drama China”), dan huruf unicode. Yang tidak boleh: garis miring <code>/</code> dan <code>\</code>, <code>..</code>, tanda <code>? # %</code>, dan spasi di awal/akhir. Panjang nama 1–100 karakter.</li>
            <li>Centang “Add a README file” hanya kalau kamu mau repo langsung berisi README. Kalau tidak dicentang, repo dibuat kosong — tidak apa-apa, kamu bisa push nanti.</li>
            <li>Di halaman repo, bagian “Clone” menampilkan URL HTTPS-nya. Salin, lalu di komputermu jalankan <code>git clone</code> dengan URL itu.</li>
            <li>Untuk push pertama dari proyek yang sudah ada di komputermu, jalankan perintah di bawah (ganti nama-kamu/nama-repo). Saat diminta password, isi dengan PAT, bukan kata sandi akun.</li>
          </Steps>
          <Code>{`git clone https://git.sbmedia.my.id/nama-kamu/nama-repo.git

# atau, dari proyek yang sudah ada:
git remote add origin https://git.sbmedia.my.id/nama-kamu/nama-repo.git
git branch -M main
git push -u origin main`}</Code>
          <p className="mt-2 text-sm text-[#7d8590]">
            File di repo bisa dilihat di tab <strong>Code</strong>: klik folder untuk masuk, klik file untuk melihat isinya.
            Tombol “Download ZIP of main” di bagian Clone mengunduh seluruh isi repo sebagai ZIP.
          </p>
        </Card>

        <Card className="p-5">
          <H id="tambah-file">6. Tambah file: buat &amp; upload lewat web</H>
          <Steps>
            <li>Di tab <strong>Code</strong> sebuah repo, klik tombol <strong>Add file ▾</strong> (di bawah daftar file), lalu pilih <strong>Create new file</strong>: tulis nama file (boleh pakai folder, mis. <code>docs/panduan.md</code>), tulis isinya di editor, isi pesan commit, lalu “Commit”.</li>
            <li>Untuk mengunggah file dari komputermu, pilih <strong>Upload files</strong>: seret (drag &amp; drop) file ke kotak yang tersedia, atau klik kotaknya untuk memilih banyak file sekaligus. Semua file yang dipilih masuk dalam <strong>satu commit</strong> yang sama, ke folder yang sedang kamu buka (atau ke root repo kalau kamu di root).</li>
            <li>Batas upload: maksimal 100 file dan total 50 MB sekali upload. File biner (gambar, ZIP, dan sejenisnya) ikut tersimpan apa adanya.</li>
            <li>Isi pesan commit kalau mau (kalau kosong, SB Git mengisi otomatis, mis. “Upload 3 files via web”), pastikan branch-nya benar, lalu klik “Upload files”. Setelah berhasil kamu kembali ke halaman repo.</li>
            <li>Edit file: buka file di tab Code, klik <strong>Edit</strong>, ubah isinya, lalu commit. Hapus file: buka file, klik <strong>Delete</strong>, lalu konfirmasi. Semua perubahan ini adalah commit git sungguhan — bisa dilihat di tab <strong>Commits</strong>.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="branch">7. Branch, compare &amp; tag</H>
          <Steps>
            <li>Buat branch baru dari halaman <strong>Branches</strong> (tautan “branches” di tab Code): isi nama branch dan pilih branch asal (mis. <code>main</code>).</li>
            <li>Pindah branch lewat dropdown branch di tab Code — daftar file langsung berubah mengikuti branch itu.</li>
            <li>Bandingkan dua branch lewat halaman Compare: buka alamat <code>#/nama-kamu/nama-repo/compare/main...nama-branch</code> — kamu melihat daftar commit dan perbedaan file (diff tiga titik dari merge-base).</li>
            <li>Buat tag dari halaman <strong>Branches / Tags</strong>: isi nama tag dan pilih branch atau commit asal. Tag biasa dipakai untuk menandai versi rilis.</li>
            <li>Branch default tidak bisa dihapus; branch lain bisa dihapus dari halaman yang sama.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="issues">8. Issues</H>
          <Steps>
            <li>Buka tab <strong>Issues</strong> di repo, klik <strong>New issue</strong>, isi judul dan isi, lalu buat. Daftar issue bisa disaring berdasarkan status (Open/Closed/All), label, dan assignee.</li>
            <li>Di dalam issue, kamu bisa menulis komentar, menutup issue dengan tombol <strong>Close issue</strong> (atau membukanya lagi), dan memilih milestone.</li>
            <li>Label dikelola di dalam halaman issue (bagian “Labels”): buat label baru dengan nama dan warna, atau hapus label yang ada. Label dipakai untuk mengelompokkan issue, mis. <code>bug</code> atau <code>enhancement</code>.</li>
            <li>Milestone dibuat dan dipilih dari halaman issue — dipakai untuk mengelompokkan issue ke target tertentu.</li>
            <li>Penugasan (assign): issue bisa ditugaskan ke pengguna dengan mengisi assignee di halaman issue.</li>
            <li>Auto-close: kalau pesan commit atau isi pull request menulis <code>Fixes #123</code>, <code>Closes #123</code>, atau <code>Resolves #123</code>, issue nomor 123 otomatis tertutup saat perubahan itu masuk (merge).</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="pr">9. Pull requests</H>
          <Steps>
            <li>Buka tab <strong>Pull requests</strong>, klik <strong>New pull request</strong>, pilih branch asal (head) dan branch tujuan (base, biasanya <code>main</code>), isi judul dan deskripsi, lalu buat. Bisa juga dibuat sebagai <strong>Draft</strong> — draft tidak bisa di-merge sampai ditandai siap.</li>
            <li>Di dalam PR ada tiga tab: <strong>Conversation</strong> (diskusi), <strong>Commits</strong> (daftar commit di PR), dan <strong>Files changed</strong> (perbedaan file).</li>
            <li>Review: tulis review dengan status Approve, Request changes, atau Comment. Komentar per baris kode bisa ditambahkan dari tab Files changed — isi nama file, nomor baris, dan isi komentar.</li>
            <li>Merge: pilih cara merge — <strong>Merge</strong> (commit merge biasa), <strong>Squash</strong> (semua commit jadi satu), atau <strong>Rebase</strong> — lalu klik merge. Kalau ada konflik atau status check yang gagal, tombol merge menampilkan alasannya dan PR tidak bisa di-merge sampai diperbaiki.</li>
            <li>PR yang sudah di-merge bisa di-<strong>Revert</strong> dari halaman PR — revert membuat PR baru yang membatalkan perubahan itu.</li>
            <li>Pemilik file otomatis diminta review kalau repo punya file <code>.github/CODEOWNERS</code> yang mengatur siapa pemilik tiap folder/file.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="actions">10. Actions (otomatisasi)</H>
          <Steps>
            <li>Workflow ditulis sebagai file YAML di folder <code>.github/workflows/</code> di repo (mis. <code>.github/workflows/test.yml</code>). SB Git membaca workflow itu dari branch default.</li>
            <li>Buka tab <strong>Actions</strong> untuk melihat daftar workflow dan riwayat run. Klik <strong>Run workflow</strong>, pilih branch/ref, isi input (JSON, opsional), lalu jalankan.</li>
            <li>Klik sebuah run untuk membaca log tiap langkahnya. Nilai secret di log disamarkan (tampil sebagai <code>***</code>).</li>
            <li>Secret &amp; variable diatur di repo: <strong>Settings → Secrets &amp; variables</strong>. Secret dienkripsi saat disimpan dan tidak pernah ditampilkan lagi setelah disimpan; variable tampil apa adanya.</li>
            <li>Status check: hasil run Actions dipakai sebagai status check. Kalau branch diproteksi dengan “Require status checks”, PR tidak bisa di-merge sebelum check-nya lolos. Catatan jujur: yang menjalankan workflow adalah satu runner lokal di server ini, bukan armada runner seperti di GitHub.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="projects">11. Projects, Discussions, Wiki &amp; Gists</H>
          <Steps>
            <li><strong>Projects</strong> — tab <strong>Projects</strong> di repo: buat board untuk mengatur issue, pull request, dan draf. Ada dua tampilan: Board (kolom Todo / In Progress / Done, item bisa dipindah antar kolom) dan Table.</li>
            <li><strong>Discussions</strong> — tab <strong>Discussions</strong>: buat diskusi baru dengan judul, isi, dan kategori. Diskusi bisa di-upvote dan dikomentari; bedanya dengan issue, diskusi untuk tanya-jawab dan obrolan, bukan untuk melaporkan bug.</li>
            <li><strong>Wiki</strong> — tab <strong>Wiki</strong>: halaman dokumentasi repo. Wiki disimpan di repository git terpisah (<code>nama-repo.wiki.git</code>) sehingga riwayatnya tidak bercampur dengan kode.</li>
            <li><strong>Gists</strong> — buka <a href="#/gists">Gists</a>: buat cuplikan kode (snippet) dengan satu atau beberapa file. Setiap gist adalah repository git kecil yang punya riwayat revisi sendiri, dan bisa dibagikan tanpa membuat repository penuh.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="releases">12. Releases</H>
          <Steps>
            <li>Buka halaman <strong>Releases</strong> dari repo (tautan “View releases” di bagian kanan tab Code), lalu buat rilis baru: isi tag (mis. <code>v1.0.0</code>), nama rilis, dan catatan rilis. Bisa ditandai sebagai draft atau prerelease.</li>
            <li>File biner (mis. APK, installer, arsip ZIP) dilampirkan ke rilis sebagai aset. Catatan jujur: mengunggah aset saat ini dilakukan lewat API upload aset (<code>POST /api/v1/repos/:owner/:repo/releases/:id/assets</code>) — tombol upload di halaman web belum tersedia, tapi aset yang sudah diunggah tampil dan bisa diunduh dari halaman rilis.</li>
            <li>Setiap rilis terikat ke satu tag git; menghapus tag tidak otomatis menghapus rilisnya.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="star">13. Star, Watch, Fork &amp; Pin</H>
          <Steps>
            <li>Di tab <strong>Code</strong>, tombol <strong>Star</strong> menandai repo sebagai favoritmu; <strong>Watch</strong> membuatmu menerima notifikasi untuk aktivitas di repo itu; <strong>Fork</strong> menyalin repo ke akunmu sendiri (fork tercatat di repo aslinya).</li>
            <li><strong>Pin</strong> hanya bisa dipakai pemilik repo: repo yang di-pin tampil di halaman profilmu. Maksimal 6 repo yang di-pin; mem-pin repo ke-7 ditolak.</li>
            <li>Repo yang kamu star, fork, dan pin bisa dilihat lagi dari halaman profilmu.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="search">14. Search &amp; Notifications</H>
          <Steps>
            <li>Cari lewat kotak “Type / to search” di atas, atau buka <a href="#/search">Search</a>. Kamu bisa mencari repository, kode, issue, dan pengguna.</li>
            <li>Pakai qualifier untuk mempersempit hasil, mis. <code>repo:nama-kamu/nama-repo</code>, <code>user:nama-kamu</code>, <code>language:python</code>, <code>label:bug</code>, <code>author:nama-kamu</code>, <code>is:open</code>, <code>stars:&gt;10</code>.</li>
            <li>Notifikasi ada di ikon lonceng di atas, atau di <a href="#/notifications">Notifications</a>. Kamu diberi tahu saat ditugaskan (assign), disebut (mention), atau saat thread yang kamu ikuti berubah. Notifikasi bisa ditandai sudah dibaca, disimpan, atau ditandai selesai — dikelompokkan per repository.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="org">15. Organisasi &amp; tim</H>
          <Steps>
            <li>Buat organisasi dari <a href="#/new-org">Create an organization</a> (atau <a href="#/orgs">Organizations</a>): organisasi mengelompokkan repository, tim, dan anggota di bawah satu nama.</li>
            <li>Di halaman organisasi, kamu bisa melihat daftar anggota dan repository organisasi, serta membuat <strong>team</strong> dan menambahkan anggota ke dalamnya.</li>
            <li>Kolaborator per repo diatur di repo: <strong>Settings → Access</strong>. Tambahkan username, pilih peran — <code>Read</code> (hanya baca), <code>Triage</code>, <code>Write</code> (bisa push &amp; ubah issue/PR), <code>Maintain</code>, atau <code>Admin</code> — lalu simpan. Kolaborator bisa dihapus dari daftar yang sama.</li>
            <li>Peran di organisasi (owner/admin/member) berbeda dengan peran kolaborator di satu repo; pemilik repo tetap yang paling berkuasa di repo itu.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="pengaturan-repo">16. Pengaturan repository</H>
          <Steps>
            <li>Buka tab <strong>Settings</strong> di repo. Tab <strong>General</strong> mengubah deskripsi, website, topik, dan branch default.</li>
            <li><strong>Branches</strong> (Branch protection): pilih branch, lalu centang aturan yang mau dipakai — wajib review PR sebelum merge, wajib status check lolos, wajib resolusi percakapan, blokir force push, dan blokir penghapusan branch. Branch yang diproteksi menolak force-push dan penghapusan saat <code>git push</code>.</li>
            <li><strong>Webhooks</strong>: daftarkan URL yang akan menerima pemberitahuan (POST) setiap ada push, PR, atau issue. Kamu bisa memilih event-nya dan mengisi secret — setiap pengiriman ditandai HMAC supaya penerima bisa memastikan asalnya dari SB Git.</li>
            <li><strong>Secrets &amp; variables</strong>: rahasia untuk Actions (lihat bagian 10). Nilai secret tidak pernah ditampilkan lagi setelah disimpan.</li>
            <li><strong>Pages</strong>: publikasikan situs statis dari repo — isi branch dan folder (mis. <code>/docs</code>), simpan, lalu situsmu tampil di <code>/pages/nama-kamu/nama-repo/</code>.</li>
            <li><strong>Danger zone</strong>: rename (ganti nama repo), transfer (pindah kepemilikan ke user/org lain), arsip (repo jadi hanya-baca), dan hapus repo. Menghapus repo meminta kamu mengetik nama repo persis sebagai konfirmasi — dan tidak bisa dibatalkan.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="insights">17. Insights &amp; Security</H>
          <Steps>
            <li>Tab <strong>Insights</strong> menampilkan kontributor (dihitung dari git log: siapa, berapa commit) dan traffic (kunjungan/clone dari log request server). Angkanya dihitung dari data nyata, bukan karangan.</li>
            <li>Tab <strong>Security</strong> menampilkan kebijakan keamanan repo dari file <code>SECURITY.md</code> (kalau ada), dependency graph (daftar dependensi yang terdeteksi dari file repo), dan tombol <strong>Download SBOM (SPDX JSON)</strong> untuk mengunduh daftar dependensi itu.</li>
            <li>Secret scanning di halaman Security memakai pola lokal (mis. pola kunci AWS) untuk menandai secret yang tidak sengaja ter-commit. Catatan jujur: ini bukan katalog secret milik GitHub dan tidak bisa memberi tahu penyedia pihak ketiga.</li>
            <li>Push yang mengandung secret yang terdeteksi juga bisa ditolak langsung oleh hook pre-receive di server — commit-nya harus diperbaiki dulu sebelum bisa di-push.</li>
          </Steps>
        </Card>

        <Card className="p-5">
          <H id="api">18. REST API</H>
          <Steps>
            <li>SB Git punya REST API untuk hampir semua fitur di atas — dokumentasinya ada di file <code>docs/API.md</code> di repository SB Git.</li>
            <li>Autentikasi memakai header <code>Authorization: Bearer &lt;token&gt;</code>, dengan token JWT dari login atau PAT dari bagian 2.</li>
            <li>Contoh — melihat detail sebuah repo (ganti alamat situs dan nama repo dengan yang kamu pakai):</li>
          </Steps>
          <Code>{`curl -H "Authorization: Bearer <PAT kamu>" \\
  https://git.sbmedia.my.id/api/v1/repos/nama-kamu/nama-repo`}</Code>
          <p className="mt-2 text-sm text-[#7d8590]">
            Untuk git push, autentikasinya berbeda: pakai HTTP Basic (username + PAT sebagai password), seperti di bagian 2.
          </p>
        </Card>
      </div>
    </div>
  );
}
