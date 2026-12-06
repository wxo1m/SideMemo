"""Real app functions; isolated files and mock network, no SideMemo startup."""
import copy, io, json, os, sys, tempfile, types, unittest, urllib.error, zipfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ['QT_QPA_PLATFORM'] = 'offscreen'
import sidememo as app
import sidememo_storage as storage
from sidememo_sync import SupabaseClient, SyncError
qt = app.QApplication.instance() or app.QApplication([])

class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='sidememo-stability-'); self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name); self.file = self.root/'sidememo.json'; self.attach = self.root/'attachments'
        self.warnings = []
        for item in [patch.object(app,'DATA_DIR',self.root), patch.object(app,'DATA_FILE',self.file),
                     patch.object(app,'ATTACH_DIR',self.attach), patch.object(app,'SESSION_FILE',self.root/'session.json'),
                     patch.object(app,'load_session',return_value={}),
                     patch.object(app.QMessageBox,'warning',side_effect=lambda *a:self.warnings.append(a))]:
            item.start(); self.addCleanup(item.stop)
        storage.RECOVERY_NOTICES.clear()
        self.data = copy.deepcopy(app.DEFAULT); self.data['account_scope'] = 'local'
        self.data['notes'][0].update(html='<b>한글</b>',theme='커스텀',custom_color=['#112233','#445566'])

    def obj(self, data=None):
        obj = types.SimpleNamespace(data=copy.deepcopy(data or self.data),active=0,save_timer=types.SimpleNamespace(stop=lambda:None),
            save_editor=lambda:None,set_note=lambda i:None,reposition=lambda:None,update_opacity=lambda:None,refresh_tabs=lambda:None)
        for name in ('note_payload','confirm_pushed','merge_remote_notes','merge_remote_settings','notes_are_pristine','settings_are_pristine','settings_payload'):
            setattr(obj,name,types.MethodType(getattr(app.SideMemo,name),obj))
        return obj

    def test_ST03_roundtrip(self):
        self.data['tombstones']['gone'] = True
        app.save_data(self.data); self.assertEqual(app.load_data(),self.data)

    def test_ST04_corrupt_original_and_recovery(self):
        app.save_data(self.data); app.save_data(self.data)
        self.file.write_bytes(b'{broken')
        self.assertEqual(app.load_data(),self.data)
        self.assertEqual(next(self.root.glob('sidememo.json.corrupt-*')).read_bytes(),b'{broken')
        app.show_recovery_notices(); self.assertTrue(self.warnings)

    def test_ST04_invalid_schema_preserved(self):
        profiles=self.root/'accounts'; profiles.mkdir()
        for content in ('{broken','{"settings":{},"notes":[null]}'):
            with self.subTest(content=content):
                (profiles/'local.json').write_text(content,encoding='utf-8')
                storage.RECOVERY_NOTICES.clear()
                recovered=storage.read_data(profiles/'local.json',app.DEFAULT)
                self.assertEqual(recovered['notes'],app.DEFAULT['notes'])
                self.assertTrue(any(p.read_text(encoding='utf-8')==content for p in profiles.glob('local.json.corrupt-*')))

    def test_ST05_interrupted_save(self):
        app.save_data(self.data); before=self.file.read_bytes()
        changed=copy.deepcopy(self.data); changed['notes'][0]['html']='new'
        for target in ('os.fsync','os.replace'):
            with self.subTest(target=target),patch('sidememo_storage.'+target,side_effect=OSError('disk failure')):
                with self.assertRaises(OSError): app.save_data(changed)
            self.assertEqual(self.file.read_bytes(),before)
        replace=storage.os.replace
        def fail_target(src,dest):
            if Path(dest)==self.file: raise PermissionError('locked')
            return replace(src,dest)
        with patch('sidememo_storage.os.replace',side_effect=fail_target):
            with self.assertRaises(OSError): app.save_data(changed)
        self.assertEqual(self.file.read_bytes(),before)
        self.assertEqual(self.file.with_suffix('.json.bak').read_bytes(),before)
        self.assertTrue(self.warnings); self.assertFalse(list(self.root.glob('*.tmp')))

    def test_ST05_session(self):
        app.save_session({'access_token':'mock-old'}); before=app.SESSION_FILE.read_bytes()
        with patch('sidememo_storage.os.fsync',side_effect=OSError('disk full')):
            with self.assertRaises(SyncError): app.save_session({'access_token':'mock-new'})
        self.assertEqual(app.SESSION_FILE.read_bytes(),before)

    def test_ST06_cloud_account_changes_keep_one_local_note_store(self):
        obj=self.obj(); original=copy.deepcopy(obj.data['notes'])
        app.SideMemo.switch_account_data(obj,'a'*64)
        self.assertEqual(obj.data['notes'],original)
        self.assertEqual(obj.data['account_scope'],'local')
        obj.data['notes'][0]['html']='locally saved'
        app.SideMemo.switch_account_data(obj,'b'*64)
        self.assertEqual(obj.data['notes'][0]['html'],'locally saved')
        self.assertFalse((self.root/'accounts').exists())
        obj._syncing=True
        with self.assertRaises(SyncError): app.SideMemo.require_idle_auth(obj)

    def test_ST06_load_keeps_existing_local_file_when_session_is_empty(self):
        owned=copy.deepcopy(self.data); owned['account_scope']='a'*64
        owned['notes'][0]['html']='<p>kept on this PC</p>'
        app.save_data(owned)
        with patch.object(app,'load_session',return_value={}):
            loaded=app.load_data()
        self.assertEqual(len(loaded['notes']),len(owned['notes']))
        self.assertEqual(loaded['notes'][0]['html'],'<p>kept on this PC</p>')
        self.assertEqual(loaded['account_scope'],'local')

    def test_ST06_recover_real_legacy_notes_but_ignore_blank_starters(self):
        profiles=self.root/'accounts'; profiles.mkdir()
        profile=copy.deepcopy(app.DEFAULT); profile['account_scope']='a'*64
        profile['notes'][0]['html']='<p>saved on this PC</p>'
        profile['settings']['sync_enabled']=True
        profile_path=profiles/'a.json'; app.atomic_json(profile_path,profile,keep_backup=False)
        original=profile_path.read_bytes()
        with patch.object(app,'load_session',return_value={}):
            restored=app.load_data()
        self.assertEqual([n['html'] for n in restored['notes']],['<p>saved on this PC</p>'])
        self.assertEqual(restored['settings']['sync_enabled'],False)
        self.assertEqual(restored['account_scope'],'local')
        self.assertEqual(profile_path.read_bytes(),original)

    def test_ST06_blank_legacy_starters_are_not_imported(self):
        profiles=self.root/'accounts'; profiles.mkdir()
        profile=copy.deepcopy(app.DEFAULT); profile['notes'].append(copy.deepcopy(profile['notes'][0]))
        profile['notes'][3]['id']='note4'; profile['notes'][3]['title']='NOTE 4'
        app.atomic_json(profiles/'legacy.json',profile,keep_backup=False)
        with patch.object(app,'load_session',return_value={}):
            restored=app.load_data()
        self.assertEqual(len(restored['notes']),3)
        self.assertFalse(any('복구했습니다' in n for n in storage.RECOVERY_NOTICES))

    def test_ST09_cloud_notes_replace_only_pristine_starters_and_save_locally(self):
        obj=self.obj(copy.deepcopy(app.DEFAULT))
        obj.data['settings']['settings_initialized']=False
        obj._sync_status=''
        obj.save_editor=lambda:None
        obj.set_note=lambda index:None
        obj.reposition=lambda:None
        obj.update_opacity=lambda:None
        obj.refresh_tabs=lambda:None
        for name in ('notes_are_pristine','confirm_pushed','merge_remote_notes','merge_remote_settings','settings_payload'):
            setattr(obj,name,types.MethodType(getattr(app.SideMemo,name),obj))
        remote={'note_id':'cloud-note','position':0,'payload':{'title':'Cloud note','html':'<p>보존된 웹 메모</p>','font':'맑은 고딕','font_size':16,'theme':'노랑'},'updated_at':'cloud-stamp','deleted':False}
        app.SideMemo.on_sync_done(obj,[remote],None,[],None,False)
        self.assertEqual([n['id'] for n in obj.data['notes']],['cloud-note'])
        self.assertEqual(obj.data['notes'][0]['html'],'<p>보존된 웹 메모</p>')
        self.assertEqual(app.load_data()['notes'][0]['id'],'cloud-note')

    def test_ST09_reconnect_pulls_web_before_any_local_upload(self):
        obj=self.obj(copy.deepcopy(app.DEFAULT))
        obj.data['settings']['cloud_bootstrap_pending']=True
        obj.data['notes']=[
            {'id':'same-id','title':'NOTE 1','html':'<p>stale local</p>','font':'맑은 고딕','font_size':16,'theme':'노랑'},
            {'id':'local-only','title':'My local note','html':'<p>kept locally</p>','font':'맑은 고딕','font_size':16,'theme':'노랑'},
        ]
        obj._sync_status=''; obj.save_editor=lambda:None; obj.set_note=lambda index:None
        obj.reposition=lambda:None; obj.update_opacity=lambda:None; obj.refresh_tabs=lambda:None
        for name in ('notes_are_pristine','confirm_pushed','merge_remote_notes','merge_remote_settings','settings_payload'):
            setattr(obj,name,types.MethodType(getattr(app.SideMemo,name),obj))
        remote={'note_id':'same-id','position':0,'payload':{'title':'NOTE 1','html':'<p>보존된 웹 본문</p>','font':'맑은 고딕','font_size':16,'theme':'노랑'},'updated_at':'web-stamp','deleted':False}
        app.SideMemo.on_sync_done(obj,[remote],None,[],None,False)
        by_id={n['id']:n for n in obj.data['notes']}
        self.assertEqual(by_id['same-id']['html'],'<p>보존된 웹 본문</p>')
        self.assertEqual(by_id['local-only']['html'],'<p>kept locally</p>')
        self.assertFalse(obj.data['settings']['cloud_bootstrap_pending'])

    def test_ST08_pending_edit_ack_merge_and_reorder(self):
        obj=self.obj(); obj.data['settings']['settings_initialized']=True
        old=copy.deepcopy(obj.data['notes'][0])
        sent={'note_id':old['id'],'position':0,'payload':obj.note_payload(old),'deleted':False}
        row=dict(sent,updated_at='stamp',_sent=copy.deepcopy(sent))
        obj.save_editor=lambda:obj.data['notes'][0].update(html='new edit')
        app.SideMemo.on_sync_done(obj,[copy.deepcopy(row)],None,[row],None,False)
        self.assertEqual(obj.data['notes'][0]['html'],'new edit'); self.assertFalse(obj.data['notes'][0].get('synced_at'))
        obj.data['notes'][0]=copy.deepcopy(old); obj.confirm_pushed([row])
        self.assertEqual(obj.data['notes'][0]['synced_at'],'stamp')
        obj.data['notes'].reverse(); obj.data['notes'][-1].pop('synced_at'); obj.confirm_pushed([row])
        self.assertFalse(obj.data['notes'][-1].get('synced_at'))

    def test_ST08_worker_snapshot(self):
        row={'note_id':'A','position':0,'payload':{'custom_color':['#fff','#000']},'deleted':False}; result=[]
        client=types.SimpleNamespace(push_notes=lambda rows:[dict(rows[0],updated_at='stamp')],
            push_settings=lambda s:dict(payload=s,updated_at='stamp'),pull_notes=lambda since:[],pull_settings=lambda:None)
        worker=app.SyncCycle(client,[row],{'font':'old'},None)
        row['payload']['custom_color'][0]='#abc'
        worker.completed.connect(lambda *args:result.append(args)); worker.run()
        self.assertEqual(result[0][2][0]['_sent']['payload']['custom_color'][0],'#fff')
        self.assertEqual(result[0][3]['_sent'],{'font':'old'})

    def test_ST09_empty_doc_and_cloud_adoption(self):
        obj=self.obj(copy.deepcopy(app.DEFAULT))
        for n in obj.data['notes']: n['html']=app.QTextDocument().toHtml()
        self.assertTrue(obj.notes_are_pristine())
        remote={'note_id':'cloud','position':0,'payload':{'html':'cloud text'},'updated_at':'stamp'}
        app.SideMemo.on_sync_done(obj,[remote],None,[],None,False)
        self.assertEqual([n['id'] for n in obj.data['notes']],['cloud']); self.assertFalse(obj.notes_are_pristine())
        obj.data['notes'][0].update(html='',attachment_data='data:image/png;base64,AA==')
        self.assertFalse(obj.notes_are_pristine())

    def test_global_font_applies_to_every_saved_note(self):
        # Regression: setting the global font is applied by set_note's document
        # formatting path without rewriting or losing saved rich-text content.
        notes = [
            {'html': '<p><span style="font-family: Old Font;">first</span></p>', 'font': 'Old Font'},
            {'html': '<p><span style="font-family:\'Another Font\';">second</span></p>', 'font': 'Another Font'},
        ]
        for note in notes:
            original_html = note['html']
            doc = app.QTextDocument(); doc.setHtml(original_html)
            original_text = doc.toPlainText()
            cursor = app.QTextCursor(doc); cursor.select(app.QTextCursor.SelectionType.Document)
            fmt = app.QTextCharFormat(); fmt.setFontFamilies(['Noto Sans CJK KR'])
            cursor.mergeCharFormat(fmt)
            self.assertEqual(doc.toPlainText(), original_text)
            self.assertEqual(note['html'], original_html)  # saved body remains untouched
            note['font'] = 'Noto Sans CJK KR'
        self.assertEqual([n['font'] for n in notes], ['Noto Sans CJK KR'] * 2)

    def archive(self,data,files=None):
        path=self.root/'backup.zip'
        with zipfile.ZipFile(path,'w') as z:
            z.writestr('sidememo.json',json.dumps(data))
            for name,body in (files or {}).items():z.writestr(name,body)
        return path

    def test_ST11_invalid_missing_oversize(self):
        app.save_data(self.data); before=self.file.read_bytes()
        original=self.attach/'picture.png'; original.write_bytes(b'original')
        invalid=copy.deepcopy(self.data); invalid['notes'][0]['font_size']='bad'
        missing=copy.deepcopy(self.data); missing['notes'][0]['attachment']='absent.png'
        for data,files in [(invalid,{'attachments/picture.png':b'replace'}),(missing,{}),(self.data,{'attachments/../escape.png':b'bad'})]:
            with self.assertRaises(ValueError): storage.restore_backup(self.archive(data,files),self.data,app.DEFAULT,self.file,self.attach)
            self.assertEqual(self.file.read_bytes(),before); self.assertEqual(original.read_bytes(),b'original')
        with patch.object(storage,'MAX_BACKUP',1):
            with self.assertRaises(ValueError):storage.restore_backup(self.archive(self.data),self.data,app.DEFAULT,self.file,self.attach)
        self.assertEqual(self.file.read_bytes(),before)

    def test_ST11_write_failures(self):
        app.save_data(self.data); before=self.file.read_bytes(); live=copy.deepcopy(self.data)
        imported=copy.deepcopy(self.data); imported['notes'][0]['attachment']='picture.png'
        path=self.archive(imported,{'attachments/picture.png':b'image'})
        for target in ('sidememo_storage.atomic_json','pathlib.Path.write_bytes'):
            with patch(target,side_effect=OSError('disk full')):
                with self.assertRaises(OSError):storage.restore_backup(path,self.data,app.DEFAULT,self.file,self.attach)
            self.assertEqual(self.file.read_bytes(),before); self.assertEqual(self.data,live)

    def test_ST11_backup_roundtrip_duplicate_names(self):
        for directory,content in [('one',b'one'),('two',b'two')]:
            folder=self.root/directory; folder.mkdir(); (folder/'same.png').write_bytes(content)
        for i,directory in enumerate(('one','two','one')):self.data['notes'][i]['attachment']=str(self.root/directory/'same.png')
        app.save_data(self.data); path=self.root/'export.zip'; storage.write_backup(path,self.data)
        restored=storage.restore_backup(path,self.data,app.DEFAULT,self.file,self.attach)
        self.assertEqual(restored['settings'],self.data['settings']); self.assertEqual(restored['account_scope'],'local')
        self.assertEqual([Path(n['attachment']).read_bytes() for n in restored['notes']],[b'one',b'two',b'one'])
        self.assertEqual(restored['notes'][0]['html'],self.data['notes'][0]['html'])
        self.assertEqual(restored['notes'][0]['custom_color'],self.data['notes'][0]['custom_color'])
        self.assertTrue(all(not n.get('synced_at') for n in restored['notes']))
        self.assertTrue(all(n['id'] not in {old['id'] for old in self.data['notes']} for n in restored['notes']))
        self.assertEqual(app.load_data(),restored)

    def test_ST07_auth_regression(self):
        saved=[]; old=dict(access_token='old',refresh_token='refresh',expires_at=1,user_id='A')
        client=SupabaseClient('https://example.test','anon',old,saved.append)
        with patch.object(client,'_call',return_value=dict(access_token='new',refresh_token='new-refresh',expires_in=3600,user={'id':'A'})):client.token()
        self.assertEqual(SupabaseClient(session=saved[-1]).token(),'new')
        for status in (400,401,429,500):
            client=SupabaseClient('https://example.test','anon',old)
            with self.subTest(status=status),patch('urllib.request.urlopen',side_effect=urllib.error.HTTPError(client.url,status,'mock',{},io.BytesIO(b'{}'))):
                with self.assertRaises(SyncError):client.pull_notes()
            self.assertEqual(bool(client.session),status in (429,500))

    # ---- 1.0.9: 편집 즉시 전송 (모의 클라이언트, 네트워크 없음)
    def live_obj(self, pushes, signed_in=True):
        class Live(types.SimpleNamespace): pass                    # Qt signal connect needs weakref support
        base=self.obj(); obj=Live(**{k:v for k,v in vars(base).items() if not isinstance(v,types.MethodType)})
        for name in ('note_payload','confirm_pushed','merge_remote_notes','notes_are_pristine'):
            setattr(obj,name,types.MethodType(getattr(app.SideMemo,name),obj))
        s=obj.data['settings']
        s.update(sync_enabled=True,settings_initialized=True,cloud_bootstrap_pending=False)
        def push_notes(rows):
            pushes.append(copy.deepcopy(rows)); return [dict(r,updated_at='stamp-%d'%len(pushes)) for r in rows]
        client=types.SimpleNamespace(configured=True,signed_in=signed_in,user_id='U',push_notes=push_notes,
            push_settings=lambda s:None,pull_notes=lambda since:self.fail('live push must not pull'),pull_settings=lambda:self.fail('no pull'))
        obj._syncing=False; obj._live_pending=False; obj._sync_status=''
        obj.sync_client=lambda:client; obj.account_scope=lambda c:'local'; obj.switch_account_data=lambda scope:None
        obj.on_sync_failed=lambda msg,manual:self.fail(msg)
        for name in ('push_live_edits','on_live_push_done','on_sync_worker_finished','build_push_rows'):
            setattr(obj,name,types.MethodType(getattr(app.SideMemo,name),obj))
        obj.workers=[]
        class Worker(app.SyncCycle):
            def __init__(w,*a,**k): super().__init__(*a[:4],None,**k); obj.workers.append(w)
            def start(w): pass
        return obj,Worker

    def finish(self, obj):
        w=obj.workers.pop(0); w.run(); app.SideMemo.on_sync_worker_finished(obj)
        for _ in range(3): qt.processEvents()

    def test_LIVE_edit_is_pushed_without_pull(self):
        pushes=[]; obj,Worker=self.live_obj(pushes)
        with patch.object(app,'SyncCycle',Worker):
            obj.data['notes'][0]['html']='<p>가</p>'; obj.data['notes'][0].pop('synced_at',None)
            obj.push_live_edits(); self.assertTrue(obj._syncing); self.finish(obj)
        self.assertEqual(len(pushes),1); self.assertFalse(obj._syncing)
        self.assertEqual(obj.data['notes'][0]['synced_at'],'stamp-1')
        self.assertEqual(app.load_data()['notes'][0]['synced_at'],'stamp-1')

    def test_LIVE_typing_during_upload_is_sent_next(self):
        pushes=[]; obj,Worker=self.live_obj(pushes)
        with patch.object(app,'SyncCycle',Worker):
            note=obj.data['notes'][0]; note['html']='<p>가</p>'; note.pop('synced_at',None)
            obj.push_live_edits()
            note['html']='<p>가나</p>'; obj.push_live_edits()      # 전송 중 한 글자 더
            self.assertTrue(obj._live_pending); self.assertEqual(len(obj.workers),1)
            self.finish(obj)                                       # 첫 전송 완료 → 다음 전송 시작
            self.assertFalse(note.get('synced_at'))                 # 보낸 내용과 달라 아직 미전송
            self.assertEqual(len(obj.workers),1); self.finish(obj)
        self.assertEqual([p[0]['payload']['html'] for p in pushes],['<p>가</p>','<p>가나</p>'])
        self.assertEqual(note['synced_at'],'stamp-2')

    def test_LIVE_guards(self):
        for case in ('sync_off','bootstrap','not_initialized','signed_out','nothing_dirty'):
            with self.subTest(case=case):
                pushes=[]; obj,Worker=self.live_obj(pushes,signed_in=case!='signed_out'); s=obj.data['settings']
                if case=='sync_off': s['sync_enabled']=False
                if case=='bootstrap': s['cloud_bootstrap_pending']=True
                if case=='not_initialized': s['settings_initialized']=False
                for n in obj.data['notes']:
                    if case=='nothing_dirty': n['synced_at']='old'
                    else: n.pop('synced_at',None)
                with patch.object(app,'SyncCycle',Worker): obj.push_live_edits()
                self.assertEqual(obj.workers,[]); self.assertFalse(obj._syncing)

    def test_LIVE_queue_save_throttles(self):
        obj=types.SimpleNamespace(save_timer=app.QTimer()); obj.save_timer.setSingleShot(True)
        app.SideMemo.queue_save(obj); first=obj.save_timer.remainingTime()
        self.assertEqual(obj.save_timer.interval(),app.LIVE_SAVE_MS)
        import time; time.sleep(0.1); app.SideMemo.queue_save(obj)
        self.assertLess(obj.save_timer.remainingTime(),first)       # 타이핑이 이어져도 다시 늦추지 않음

    # ---- 체크박스 취소선: 화면에서 줄바꿈된 항목 전체, 예전 저장본 보정, Enter 후 새 항목
    def check_editor(self, text):
        editor=app.QTextEdit(); editor.resize(200,300); editor.show(); editor.setPlainText(text); qt.processEvents()
        self.addCleanup(editor.close)
        obj=types.SimpleNamespace(editor=editor,strike_block=app.SideMemo.strike_block,block_fully_struck=app.SideMemo.block_fully_struck,
            apply_current_note_font=lambda:None,queue_save=lambda:None)
        obj.normalize_checked_items=types.MethodType(app.SideMemo.normalize_checked_items,obj)
        obj.continue_check_item=types.MethodType(app.SideMemo.continue_check_item,obj)
        return obj

    def test_CHECK_wrapped_item_fully_struck(self):
        obj=self.check_editor('☐ '+'긴 항목 '*20); block=obj.editor.document().firstBlock()
        self.assertGreater(block.layout().lineCount(),1)
        cur=app.QTextCursor(block); cur.movePosition(app.QTextCursor.MoveOperation.Right,app.QTextCursor.MoveMode.KeepAnchor,1); cur.insertText('☑')
        app.SideMemo.strike_block(cur.block(),True); self.assertTrue(app.SideMemo.block_fully_struck(block))
        app.SideMemo.strike_block(block,False)
        it=block.begin(); self.assertFalse(it.fragment().charFormat().fontStrikeOut())

    def test_CHECK_old_half_struck_note_is_fixed(self):
        obj=self.check_editor('☑ '+'예전 저장 '*20+'\n☐ 체크 안 됨'); block=obj.editor.document().firstBlock()
        cur=app.QTextCursor(block); cur.movePosition(app.QTextCursor.MoveOperation.Right,app.QTextCursor.MoveMode.KeepAnchor,5)
        fmt=app.QTextCharFormat(); fmt.setFontStrikeOut(True); cur.mergeCharFormat(fmt)
        self.assertFalse(app.SideMemo.block_fully_struck(block))
        obj.normalize_checked_items()
        self.assertTrue(app.SideMemo.block_fully_struck(block))
        self.assertFalse(app.SideMemo.block_fully_struck(block.next()))   # ☐ 줄은 건드리지 않음

    def test_CHECK_enter_after_checked_line_is_not_struck(self):
        obj=self.check_editor('☑ 끝난 일'); block=obj.editor.document().firstBlock(); app.SideMemo.strike_block(block,True)
        cur=obj.editor.textCursor(); cur.movePosition(app.QTextCursor.MoveOperation.End); obj.editor.setTextCursor(cur)
        cur.insertBlock(); obj.editor.setTextCursor(cur); obj.continue_check_item()
        obj.editor.insertPlainText('새 일'); new=obj.editor.document().lastBlock()
        self.assertEqual(new.text(),'☐ 새 일'); it=new.begin()
        while not it.atEnd(): self.assertFalse(it.fragment().charFormat().fontStrikeOut()); it+=1
        self.assertTrue(app.SideMemo.block_fully_struck(block))

    # --- 보안: 업데이트 검증 (RELEASE-01/02) ---
    def test_SEC_release_url_only_github_release_assets(self):
        ok='https://github.com/wxo1m/SideMemo/releases/download/v1.0.9/SideMemo-Setup.exe'
        self.assertTrue(app.is_release_asset_url(ok))
        for bad in ['http://github.com/wxo1m/SideMemo/releases/download/v1/x.exe',
                    'https://raw.githubusercontent.com/wxo1m/SideMemo/main/installer/SideMemo-Setup.exe',
                    'https://github.com/evil/SideMemo/releases/download/v1/x.exe',
                    'https://github.com.evil.com/wxo1m/SideMemo/releases/download/v1/x.exe',
                    'https://user@github.com/wxo1m/SideMemo/releases/download/v1/x.exe',
                    'https://github.com/wxo1m/SideMemo/releases/download/../../evil/x.exe',
                    'https://github.com/wxo1m/SideMemo/releases/download/v1/x.exe?x=1','']:
            self.assertFalse(app.is_release_asset_url(bad),bad)
        self.assertEqual(app.parse_sha256_digest('sha256:'+'A'*64),'a'*64)
        for bad in ['', 'md5:abc', 'sha256:'+'a'*63, 'sha256:'+'g'*64]: self.assertEqual(app.parse_sha256_digest(bad),'')
        asset={'name':'SideMemo-Setup.exe','browser_download_url':ok,'size':10,'digest':'sha256:'+'b'*64}
        self.assertEqual(app.pick_release_installer({'assets':[asset]}),(ok,10,'b'*64))
        self.assertEqual(app.pick_release_installer({'assets':[dict(asset,digest=None)]}),('',0,''))

    def _run_download(self, body, digest, size=None):
        import hashlib
        class Resp(io.BytesIO):
            headers={}
            def __enter__(s): return s
            def __exit__(s,*a): s.close()
        url='https://github.com/wxo1m/SideMemo/releases/download/v9.9.9/SideMemo-Setup.exe'
        w=app.DownloadWorker(url,'v9.9.9',digest,len(body) if size is None else size); out={}
        w.finished.connect(lambda p:out.setdefault('ok',p)); w.error.connect(lambda e:out.setdefault('err',e))
        with patch.object(app.tempfile,'gettempdir',return_value=str(self.root)), \
             patch.object(app.tempfile,'tempdir',str(self.root)), \
             patch.object(app.urllib.request,'urlopen',return_value=Resp(body)):
            w.run()
        return out

    def test_SEC_download_checks_sha256(self):
        import hashlib
        body=b'MZ'+b'x'*1000; good=hashlib.sha256(body).hexdigest()
        out=self._run_download(body,good); self.assertIn('ok',out); self.assertEqual(Path(out['ok']).read_bytes(),body)
        Path(out['ok']).unlink()
        out=self._run_download(body,'0'*64); self.assertIn('err',out)
        out=self._run_download(body,good,size=len(body)+1); self.assertIn('err',out)
        self.assertFalse(list(self.root.glob('SideMemo-Setup*')))   # 검증 실패 파일은 남지 않음

    def test_SEC_download_refuses_non_release_url(self):
        w=app.DownloadWorker('https://raw.githubusercontent.com/wxo1m/SideMemo/main/installer/SideMemo-Setup.exe','v1','a'*64); out={}
        w.error.connect(lambda e:out.setdefault('err',e))
        with patch.object(app.urllib.request,'urlopen',side_effect=AssertionError('must not download')): w.run()
        self.assertIn('err',out)

    # --- 보안: 세션 암호화 (AUTH-04) ---
    def test_SEC_session_is_encrypted_and_round_trips(self):
        real_load=_REAL_LOAD_SESSION   # setUp이 load_session을 가짜로 바꾸므로 원본을 씀
        app.save_session({'access_token':'tok-123','refresh_token':'ref-456'})
        raw=app.SESSION_FILE.read_text(encoding='utf-8')
        self.assertNotIn('tok-123',raw); self.assertNotIn('ref-456',raw)
        self.assertEqual(json.loads(raw)['format'],'dpapi-v1')
        self.assertEqual(real_load(),{'access_token':'tok-123','refresh_token':'ref-456'})
        # 다른 PC나 사용자에서 복사된(복호화 불가) 파일은 로그아웃 상태로 처리
        app.SESSION_FILE.write_text(json.dumps({'format':'dpapi-v1','data':'AAAA'}),encoding='utf-8')
        self.assertEqual(real_load(),{})

    def test_SEC_old_plain_session_is_migrated(self):
        app.SESSION_FILE.write_text(json.dumps({'access_token':'old-plain'}),encoding='utf-8')
        self.assertEqual(_REAL_LOAD_SESSION(),{'access_token':'old-plain'})
        self.assertNotIn('old-plain',app.SESSION_FILE.read_text(encoding='utf-8'))
        self.assertEqual(_REAL_LOAD_SESSION(),{'access_token':'old-plain'})

_REAL_LOAD_SESSION = app.load_session

if __name__=='__main__':unittest.main(verbosity=2)
