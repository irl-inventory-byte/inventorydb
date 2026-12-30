import styles from "../form.module.css";

export default function FoIssueFields() {
  return (
    <div className={styles.field}>
      <span className={styles.label}>FO checkout</span>
      <fieldset className={styles.issueGroup}>
        <legend>Did you issue both a Face Mask and a Headcap to the FO?</legend>
        <div className={styles.issueOptions}>
          {["Yes", "No"].map(answer => (
            <label key={answer}>
              <input type="radio" name="maskAndHeadcap" value={answer.toLowerCase()} required autoComplete="off" />
              {answer}
            </label>
          ))}
        </div>
        <p className={styles.hint}>Required. Only Yes adds both items to the receipt note.</p>
      </fieldset>
    </div>
  );
}
